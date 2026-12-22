import { describe, it, expect, beforeAll, afterAll, beforeEach } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApp } from "../app.js";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { encryptSecret } from "../lib/crypto.js";
import { loginAs, authHeader, type Role } from "./helpers.js";
import { auditSafeText } from "../services/file-transfer.service.js";

/**
 * The transfer assembly layer over HTTP. What this file is REALLY about is
 * three sentences from docs/files.md, each turned into assertions:
 *
 *  1. COMMAND TRUTH COMES FROM RACKMAP ROWS. The wire body carries no host /
 *     user / port / bucket / endpoint field, `.strict()` refuses injected ones
 *     with 400, and the response must contain the Server row's real ip /
 *     username / port and the ObjectStoreConfig's bucket — values the client
 *     never sent and could not steer.
 *  2. NOTHING SECRET LEAVES. The fixtures below are planted in the exact
 *     columns a leak could ride (passwordEnc, accessKeyId, secretAccessKeyEnc)
 *     and asserted absent from the response body, every generated command and
 *     the audit row. `${RACKMAP_SSH_KEY}` appears as a PLACEHOLDER and the
 *     configured key is named by BASENAME only, never by container path.
 *  3. deleteExtra NEVER ships without its dry-run twin first and a
 *     --max-delete bound (RESEARCH §7); refusals stay verbatim generator text.
 *
 * The token half exercises the existing API-keys seam (short-lived, viewer
 * ceiling, shown once, revocable) — including "a minted token can download but
 * cannot plan commands or manage roots".
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
async function jsonOf(res: Response | Promise<Response>): Promise<any> {
  return (await (await res).json()) as any;
}

const app = await createApp();
const cookies = {} as Record<Role, string>;
const auth = async (role: Role = "admin") => authHeader((cookies[role] ??= await loginAs(app, role)));

// Fixture secrets: planted in the columns that would leak, asserted nowhere else.
const SSH_PW = "fixture-ssh-password-DO-NOT-LEAK";
const S3_AK = "AKIAIOSFODNN7EXAMPLE";
const S3_SK = "fixtures3secretDONOTLEAK";
const SSH_IP = "203.0.113.57"; // TEST-NET-3, routable-looking, never connected to
const SSH_USER = "ops-t5tr";
const KEY_PATH = "/var/lib/rackmap/keys/id_ed25519_t5tr";

let base: string; // local root base
let localSlug: string;
let sshSlug: string;
let s3Slug: string;
let serverId: number;
let peerServerId: number;
let saved: Record<string, unknown>;

const post = async (p: string, body: unknown, role: Role = "admin", headers: Record<string, string> = {}) =>
  app.request(`/api/v1/files/${p}`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(await auth(role)), ...headers },
    body: JSON.stringify(body),
  });

/** Every string the wire or the audit must never carry. */
const FORBIDDEN_STRINGS = [SSH_PW, S3_AK, S3_SK, KEY_PATH];

beforeAll(async () => {
  base = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "t5transfer-")));
  await fs.writeFile(path.join(base, "a.md"), "hello t5");
  await fs.writeFile(path.join(base, "b.md"), "bee t5");
  await fs.mkdir(path.join(base, "etc"), { recursive: true });
  await fs.writeFile(path.join(base, "etc", "app.conf"), "k=v\n");

  saved = {
    FILES_ENABLED: env.FILES_ENABLED,
    FILES_TRANSFER_ENABLED: env.FILES_TRANSFER_ENABLED,
    FILES_ROOT_ALLOW_DIRS: env.FILES_ROOT_ALLOW_DIRS,
    SSH_PRIVATE_KEY_PATH: env.SSH_PRIVATE_KEY_PATH,
    FILES_TRANSFER_TOKEN_TTL_MIN: env.FILES_TRANSFER_TOKEN_TTL_MIN,
    PUBLIC_BASE_URL: env.PUBLIC_BASE_URL,
  };
  Object.assign(env, {
    FILES_ENABLED: true,
    FILES_TRANSFER_ENABLED: true,
    FILES_ROOT_ALLOW_DIRS: base,
    SSH_PRIVATE_KEY_PATH: KEY_PATH,
    FILES_TRANSFER_TOKEN_TTL_MIN: 5,
    PUBLIC_BASE_URL: undefined,
  });

  await cleanup();

  const s1 = await prisma.server.create({
    data: { hostname: "t5tr-ssh.example.com", ip: SSH_IP, username: SSH_USER, sshPort: 2222, passwordEnc: encryptSecret(SSH_PW) },
  });
  serverId = s1.id;
  const s2 = await prisma.server.create({
    data: { hostname: "t5tr-peer.example.com", ip: "203.0.113.58", username: "peer-t5tr", sshPort: 22 },
  });
  peerServerId = s2.id;

  await prisma.objectStoreConfig.upsert({
    where: { id: 1 },
    create: {
      id: 1,
      endpoint: "http://minio.test.lan:9000",
      region: "auto", // MinIO-shaped: NOT an AWS region → must never surface as --region
      bucket: "t5tr-bucket",
      prefix: "backups",
      accessKeyId: S3_AK,
      secretAccessKeyEnc: encryptSecret(S3_SK),
      enabled: true,
    },
    update: { endpoint: "http://minio.test.lan:9000", region: "auto", bucket: "t5tr-bucket", prefix: "backups", accessKeyId: S3_AK, secretAccessKeyEnc: encryptSecret(S3_SK), enabled: true },
  });

  const mk = async (body: Record<string, unknown>, expectStatus = 201) => {
    const res = await app.request("/api/v1/files/roots", {
      method: "POST",
      headers: { "content-type": "application/json", ...(await auth("admin")) },
      body: JSON.stringify(body),
    });
    expect(res.status, JSON.stringify(await res.clone().json().catch(() => ({})))).toBe(expectStatus);
    return jsonOf(res);
  };
  localSlug = (await mk({ name: "t5tr local", kind: "local", localBasePath: base, readOnly: false })).slug;
  sshSlug = (await mk({ name: "t5tr ssh", kind: "ssh", serverId, sshBasePath: "/srv/t5tr-root" })).slug;
  s3Slug = (await mk({ name: "t5tr s3", kind: "s3", s3ConfigId: 1, s3Prefix: "wave" })).slug;
});

afterAll(async () => {
  Object.assign(env, saved);
  await cleanup();
  await prisma.server.deleteMany({ where: { hostname: { startsWith: "t5tr-" } } });
  await prisma.objectStoreConfig.deleteMany({ where: { id: 1 } });
  await fs.rm(base, { recursive: true, force: true });
});

async function cleanup() {
  await prisma.auditLog.deleteMany({ where: { action: { in: ["file.command", "file.transfer_token"] } } });
  await prisma.apiKey.deleteMany({ where: { name: { startsWith: "files-transfer" } } });
  await prisma.fileRoot.deleteMany({ where: { name: { startsWith: "t5tr " } } });
}

beforeEach(async () => {
  await prisma.auditLog.deleteMany({ where: { action: { in: ["file.command", "file.transfer_token"] } } });
});

/* ─────────────────────────────── RBAC / flags ─────────────────────────────── */

describe("POST transfer-commands — authz and feature flags", () => {
  it("unauthenticated 401; viewer and editor 403 (file.command is admin-only)", async () => {
    // ssh peer: a local root with a LOCAL peer is the designed 400 (see the
    // leg-pair test), which would mask the authz result here.
    const body = { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/incoming" } };
    expect((await app.request("/api/v1/files/roots/x/transfer-commands", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })).status).toBe(401);
    expect((await post(`roots/${localSlug}/transfer-commands`, body, "viewer")).status).toBe(403);
    expect((await post(`roots/${localSlug}/transfer-commands`, body, "editor")).status).toBe(403);
    expect((await post(`roots/${localSlug}/transfer-commands`, body, "admin")).status).toBe(200);
  });

  it("FILES_ENABLED=false or FILES_TRANSFER_ENABLED=false answer 404 like an unmounted path", async () => {
    const body = { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/incoming" } };
    Object.assign(env, { FILES_ENABLED: false });
    expect((await post(`roots/${localSlug}/transfer-commands`, body)).status).toBe(404);
    Object.assign(env, { FILES_ENABLED: true, FILES_TRANSFER_ENABLED: false });
    expect((await post(`roots/${localSlug}/transfer-commands`, body)).status).toBe(404);
    Object.assign(env, { FILES_TRANSFER_ENABLED: true });
    expect((await post(`roots/${localSlug}/transfer-commands`, body)).status).toBe(200);
  });

  it("unknown root 404; disabled root 403 (same rule as openVfs)", async () => {
    const body = { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/incoming" } };
    // "nope-not-here" is a well-shaped slug that simply does not exist → 404 like any miss.
    expect((await post("roots/nope-not-here/transfer-commands", body)).status).toBe(404);
    expect((await post("roots/99999999/transfer-commands", body)).status).toBe(404);
    const patch = await app.request(`/api/v1/files/roots/${localSlug}`, { method: "PATCH", headers: { "content-type": "application/json", ...(await auth("admin")) }, body: JSON.stringify({ enabled: false }) });
    expect(patch.status).toBe(200);
    expect((await post(`roots/${localSlug}/transfer-commands`, body)).status).toBe(403);
    await app.request(`/api/v1/files/roots/${localSlug}`, { method: "PATCH", headers: { "content-type": "application/json", ...(await auth("admin")) }, body: JSON.stringify({ enabled: true }) });
  });

  it("upload into a read-only root is refused (400); the writable local root accepts it", async () => {
    const body = { direction: "upload", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/incoming" } };
    expect((await post(`roots/${sshSlug}/transfer-commands`, body)).status).toBe(400); // ssh root defaults readOnly
    expect((await post(`roots/${localSlug}/transfer-commands`, body)).status).toBe(200);
  });
});

/* ─────────────────────────── command truth from rows ──────────────────────── */

describe("command truth comes from RackMap rows", () => {
  it("client-injected host/user/port/bucket/endpoint are impossible (400)", async () => {
    const injects = [
      { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/x" }, host: "attacker.example" },
      { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/x", host: "attacker.example" } },
      { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/x", port: 22, user: "root" } },
      { direction: "download", path: "a.md", peer: { kind: "s3", prefix: "x", bucket: "victim-bucket", endpoint: "https://evil.example" } },
      { direction: "download", path: "a.md", peer: { kind: "local", path: "/tmp/x", identity: "/root/.ssh/id_rsa" } },
      { direction: "sideways", path: "a.md", peer: { kind: "local", path: "/tmp/x" } },
      { direction: "download", peer: { kind: "local", path: "/tmp/x" } }, // no path/paths
    ];
    for (const b of injects) {
      const res = await post(`roots/${localSlug}/transfer-commands`, b);
      expect(res.status, JSON.stringify(b)).toBe(400);
    }
  });

  it("ssh root: ip/user/port from the Server row; key = BASENAME + placeholder only", async () => {
    const plan = await jsonOf(await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "local", path: "/home/me/a.md" } }));
    expect(plan.resolved.root).toMatchObject({ kind: "ssh", host: SSH_IP, port: 2222, user: SSH_USER, path: "/srv/t5tr-root/a.md", keyBasename: "id_ed25519_t5tr", passwordStored: true });
    const text = JSON.stringify(plan.commands);
    // The truth: the row's host is IN the command — the client never sent it.
    for (const cmd of plan.commands) {
      expect(cmd.command).toContain(SSH_IP);
      expect(cmd.command).toContain("${RACKMAP_SSH_KEY}");
      expect(cmd.command).not.toContain("/var/lib/rackmap"); // container key path never rides a command
    }
    expect(plan.placeholders.some((p: { token: string; howToGet: string }) => p.token === "${RACKMAP_SSH_KEY}" && p.howToGet.length > 10)).toBe(true);
    // requires[] is machine-readable honesty: rsync is required AND missing here.
    expect(plan.requires).toContain("rsync");
    expect(plan.containerMissingTools).toContain("rsync");
    expect(plan.caveats.join(" ")).toMatch(/does not run them for you|does not ship/);
  });

  it("s3 root: bucket/endpoint from ObjectStoreConfig; region 'auto' never surfaces as --region", async () => {
    const plan = await jsonOf(await post(`roots/${s3Slug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "local", path: "/home/me/a.md" } }));
    expect(plan.resolved.root).toMatchObject({ kind: "s3", bucket: "t5tr-bucket", endpoint: "http://minio.test.lan:9000" });
    expect(plan.resolved.root.region).toBeNull(); // "auto" is not an AWS region → omitted, not faked
    const key = plan.resolved.root.path as string;
    expect(key.startsWith("backups/wave/a.md") || key.startsWith("backups/wave")).toBe(true); // pinned under store prefix + root prefix
    for (const cmd of plan.commands) expect(new RegExp(`-{1,2}region\\s+auto`).test(cmd.command)).toBe(false);
    expect(plan.commands.length).toBeGreaterThan(0); // rclone and/or aws-s3
  });

  it("leg pairs with no honest command are 400, never a fictional command", async () => {
    expect((await post(`roots/${localSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "local", path: "/home/me/a.md" } })).status).toBe(400); // local+local
    expect((await post(`roots/${s3Slug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "s3" } })).status).toBe(400); // s3+s3
    expect((await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "ssh", serverId, path: "/srv/other" } })).status).toBe(400); // same server as the root
    // peer path must be absolute and literal:
    expect((await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "relative/x" } })).status).toBe(400);
    expect((await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/$HOME" } })).status).toBe(400);
  });

  it("a traversal path dies with 409 like everywhere else in the files API", async () => {
    const res = await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "../../etc/shadow", peer: { kind: "local", path: "/home/me/shadow" } });
    expect(res.status).toBe(409);
  });

  it("multi-path plans carry one command set per path; the path cap answers 400", async () => {
    const plan = await jsonOf(await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", paths: ["a.md", "b.md"], peer: { kind: "local", path: "/home/me" }, tool: "rsync" }));
    expect(new Set(plan.commands.map((c: { relPath: string }) => c.relPath))).toEqual(new Set(["a.md", "b.md"]));
    expect(plan.commands.every((c: { command: string }) => c.command.includes("a.md") || c.command.includes("b.md"))).toBe(true);
    const many = Array.from({ length: 201 }, (_, i) => `p${i}.dat`);
    expect((await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", paths: many, peer: { kind: "local", path: "/home/me" } })).status).toBe(400);
  });

  it("generator refusals are surfaced VERBATIM (scp + filters)", async () => {
    const plan = await jsonOf(await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "local", path: "/home/me/a.md" }, tool: "scp", filters: { include: [{ ext: ["md"] }] } }));
    expect(plan.commands).toHaveLength(0);
    expect(plan.refusals).toHaveLength(1);
    expect(plan.refusals[0].tool).toBe("scp");
    expect(plan.refusals[0].refusal).toContain("scp cannot filter");
  });

  it("httpPull: curl block with the ${RACKMAP_TOKEN} placeholder — for s3 roots too", async () => {
    const plan = await jsonOf(await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "local", path: "/home/me/a.md" } }));
    expect(plan.httpPull.url).toBe(`http://localhost/api/v1/files/r/${sshSlug}/download?path=a.md`);
    expect(plan.httpPull.curl).toContain("-fL --fail-with-body");
    expect(plan.httpPull.curl).toContain('Bearer ${RACKMAP_TOKEN}'); // placeholder, never a value
    expect(plan.httpPull.curl).not.toMatch(/Bearer sk_/);
    // s3 /download streams through RackMap's OWN bucket credentials, so an s3
    // root gets the same pull block; the bucket key still never crosses the wire.
    const s3 = await jsonOf(await post(`roots/${s3Slug}/transfer-commands`, { direction: "download", path: "x", peer: { kind: "local", path: "/home/me/x" } }));
    expect(s3.httpPull.url).toBe(`http://localhost/api/v1/files/r/${s3Slug}/download?path=x`);
    expect(s3.httpPull.curl).toContain('Bearer ${RACKMAP_TOKEN}');
    expect(s3.token.scopeRole).toBe("viewer");
    const body = JSON.stringify(s3);
    expect(body).not.toContain(S3_AK);
    expect(body).not.toContain(S3_SK);
  });
});

/* ───────────────────────────── delete guard ───────────────────────────────── */

describe("deleteExtra ships dry-run-first with --max-delete", () => {
  it("selective include → twin before twin, --delete + --max-delete=200", async () => {
    const plan = await jsonOf(
      await post(`roots/${localSlug}/transfer-commands`, {
        direction: "upload",
        path: "etc",
        peer: { kind: "ssh", serverId: peerServerId, path: "/srv/dest-root/sub" },
        deleteExtra: true,
        filters: { include: [{ ext: ["conf"] }] },
      }),
    );
    const rsync = plan.commands.filter((c: { tool: string }) => c.tool === "rsync");
    // [dry-run twin, executable] in that order — a top-to-bottom UI cannot mis-order.
    expect(rsync[0].variant).toBe("dry-run");
    expect(rsync[0].argv).toContain("-n");
    expect(rsync[1].variant).toBe("execute");
    expect(rsync[1].argv).toContain("--delete");
    expect(rsync[1].argv.some((a: string) => a.startsWith("--max-delete="))).toBe(true); // default 200
    expect(plan.deleteGuard).toEqual({ requested: true, maxDelete: 200, dryRunFirst: true });
  });

  it("deleteExtra WITHOUT a selective include set → no --delete command exists, refusals explain", async () => {
    const plan = await jsonOf(
      await post(`roots/${localSlug}/transfer-commands`, {
        direction: "upload",
        path: "etc",
        peer: { kind: "ssh", serverId: peerServerId, path: "/srv/dest-root" },
        deleteExtra: true,
      }),
    );
    expect(plan.commands.every((c: { argv: string[] }) => !c.argv.includes("--delete"))).toBe(true);
    expect(plan.refusals.length).toBeGreaterThan(0);
    expect(plan.deleteGuard?.dryRunFirst).toBe(false);
  });
});

/* ─────────────────────────── no-credential-leak ───────────────────────────── */

describe("nothing secret leaves the response or the audit row", () => {
  it("planted secrets appear in NO response bytes and NO audit field", async () => {
    // ssh root (passwordEnc planted) + s3 root (access key + secret planted),
    // each direction that resolves truth rows.
    const res = await post(`roots/${sshSlug}/transfer-commands`, { direction: "download", path: "a.md", peer: { kind: "local", path: "/home/me/a.md" } });
    const resText = await res.text();
    for (const s of FORBIDDEN_STRINGS) expect(resText).not.toContain(s);
    const s3res = await post(`roots/${s3Slug}/transfer-commands`, { direction: "download", path: "x", peer: { kind: "local", path: "/home/me/x" } });
    const s3Text = await s3res.text();
    for (const s of FORBIDDEN_STRINGS) expect(s3Text).not.toContain(s);

    const rows = await prisma.auditLog.findMany({ where: { action: "file.command" }, orderBy: { id: "desc" } });
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) {
      const text = row.afterJson ?? "";
      expect(text.length).toBeGreaterThan(2);
      for (const s of FORBIDDEN_STRINGS) expect(text).not.toContain(s);
    }
  });

  it("auditSafeText is the single sanitizer: secret shapes redact, plain text survives", () => {
    expect(auditSafeText("rsync -av ${RACKMAP_SSH_KEY} u@h:/x ./y")).toBe("rsync -av ${RACKMAP_SSH_KEY} u@h:/x ./y");
    expect(auditSafeText(`AWS_ACCESS_KEY_ID=${S3_AK}`)).toBe("[redacted:secret-shaped-text]");
    expect(auditSafeText("password=hunter2")).toBe("[redacted:secret-shaped-text]");
    expect(auditSafeText("-----BEGIN OPENSSH PRIVATE KEY-----")).toBe("[redacted:secret-shaped-text]");
    // the generator's own vocabulary survives; a REAL bearer value does not:
    expect(auditSafeText('curl -H "Authorization: Bearer ${RACKMAP_TOKEN}" https://x')).toContain("${RACKMAP_TOKEN}");
    expect(auditSafeText("Authorization: Bearer sk_live_realtoken123456")).toBe("[redacted:secret-shaped-text]");
  });

  it("file.command audits switches, paths≤50, requires[] and REDACTED display text", async () => {
    const plan = await jsonOf(
      await post(`roots/${sshSlug}/transfer-commands`, {
        direction: "download",
        paths: ["a.md", "b.md"],
        peer: { kind: "local", path: "/home/me" },
        tool: "rsync",
        checksum: true,
        compressWire: true,
      }),
    );
    expect(plan.commands.length).toBeGreaterThan(0);
    const row = await prisma.auditLog.findFirst({ where: { action: "file.command" }, orderBy: { id: "desc" } });
    expect(row?.category).toBe("security");
    const after = JSON.parse(row?.afterJson ?? "{}") as Record<string, unknown>;
    expect(after.direction).toBe("download");
    expect(after.pathCount).toBe(2);
    expect(after.paths).toEqual(["a.md", "b.md"]);
    expect(after.tool).toBe("rsync");
    expect((after.switches as Record<string, boolean>).checksum).toBe(true);
    expect((after.switches as Record<string, boolean>).compress).toBe(true);
    expect(after.rootKind).toBe("ssh");
    expect(after.peerKind).toBe("local");
    expect(Array.isArray(after.requires)).toBe(true);
    expect((after.redacted as string[]).length).toBe(plan.commands.length);
  });
});

/* ─────────────────────────── transfer tokens ──────────────────────────────── */

describe("POST transfer-token — the existing API-keys seam, honestly short-lived", () => {
  it("mints one viewer-scoped token, shown once, TTL from env, never audited raw", async () => {
    const before = Date.now();
    const res = await post(`roots/${localSlug}/transfer-token`, {});
    expect(res.status).toBe(200);
    const body = await jsonOf(res);
    expect(body.token).toMatch(/^sk_[0-9a-f]{64}$/);
    expect(body.scopeRole).toBe("viewer");
    expect(body.start).toBe(body.token.slice(0, 10));
    expect(body.revoke).toBe(`DELETE /api/v1/api-keys/${body.tokenId}`);
    const ttlMs = new Date(body.expiresAt).getTime() - before;
    expect(Math.abs(ttlMs - 5 * 60_000)).toBeLessThan(10_000);

    const row = await prisma.apiKey.findUnique({ where: { id: body.tokenId } });
    expect(row?.key).toHaveLength(64); // sha256 hex — never the raw key
    expect(row?.key).not.toBe(body.token);
    expect(row?.name).toContain("files-transfer");

    const audit = await prisma.auditLog.findFirst({ where: { action: "file.transfer_token" }, orderBy: { id: "desc" } });
    const auditText = audit?.afterJson ?? "";
    expect(auditText.length).toBeGreaterThan(2);
    expect(auditText).toContain(body.start);
    expect(auditText).not.toContain(body.token); // raw token never audited

    // Revocation reuses DELETE /api/v1/api-keys/:id (audits api_key.revoke):
    const gone = await app.request(`/api/v1/api-keys/${body.tokenId}`, { method: "DELETE", headers: await auth("admin") });
    expect(gone.status).toBe(200);
    const dl = await app.request(`/api/v1/files/r/${localSlug}/download?path=a.md`, { headers: { Authorization: `Bearer ${body.token}` } });
    expect(dl.status).toBe(401); // dead the moment you revoke it
  });

  it("a live token downloads with the session's bytes but cannot plan commands or manage roots", async () => {
    const body = await jsonOf(await post(`roots/${localSlug}/transfer-token`, {}));
    const bearer = { Authorization: `Bearer ${body.token}` };
    const dl = await app.request(`/api/v1/files/r/${localSlug}/download?path=a.md`, { headers: bearer });
    expect(dl.status).toBe(200);
    expect(await dl.text()).toBe("hello t5");
    // viewer ceiling: an admin-minted token is still capped at viewer.
    expect((await app.request("/api/v1/files/roots", { method: "POST", headers: { "content-type": "application/json", ...bearer }, body: JSON.stringify({ name: "nope", kind: "local", localBasePath: base }) })).status).toBe(403);
    const plan = await app.request(`/api/v1/files/roots/${localSlug}/transfer-commands`, {
      method: "POST",
      headers: { "content-type": "application/json", ...bearer },
      body: JSON.stringify({ direction: "download", path: "a.md", peer: { kind: "ssh", serverId: peerServerId, path: "/srv/x" } }),
    });
    expect(plan.status).toBe(403);
  });

  it("viewer role cannot mint transfer tokens (file.command floor)", async () => {
    expect((await post(`roots/${localSlug}/transfer-token`, {}, "viewer")).status).toBe(403);
  });

  it("at most 10 live transfer tokens per user", async () => {
    await prisma.apiKey.deleteMany({ where: { name: { startsWith: "files-transfer" } } });
    for (let i = 0; i < 10; i++) {
      expect((await post(`roots/${localSlug}/transfer-token`, {})).status).toBe(200);
    }
    const over = await post(`roots/${localSlug}/transfer-token`, {});
    expect(over.status).toBe(400);
    expect((await over.json() as { error: { message: string } }).error.message).toMatch(/Revoke one/);
  });
});
