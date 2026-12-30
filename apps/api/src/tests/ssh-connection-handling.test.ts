import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { createHash, generateKeyPairSync, randomBytes } from "node:crypto";
import type { AddressInfo } from "node:net";
import ssh2, { type Client, type Connection } from "ssh2";
import { prisma } from "../db.js";
import { env } from "../env.js";
import { encryptSecret } from "../lib/crypto.js";
import { SshVfs } from "../lib/files/ssh.js";
import { closeFileSshPool, fileSshPoolSize } from "../lib/files/ssh-pool.js";
import { EXEC_STARTED_MARKER, UPLOAD_COMMAND, execRemoteScript } from "../services/remote-exec.service.js";
import { connectToServer } from "../services/ssh.service.js";

/**
 * Connection lifetime, against a real SSH server running in this process: what
 * happens when the server drops the connection, when a download outlives the
 * call that opened it, and when the server is out of sessions.
 */

const { Server, utils } = ssh2;
const { OPEN_MODE, STATUS_CODE } = utils.sftp;
const PASSWORD = "in-process-test";
const FILE = randomBytes(600 * 1024);
const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");

const connections = new Set<Connection>();
let logins = 0;
let maxSessions = 10;
let sessionsOpened = 0;
/** Script runs the server started (not uploads, kills or cleanups). */
let ran: string[] = [];
let removed = 0;
let refused = 0;
/** Milliseconds before each read is answered. */
let readDelay = 0;

const dirAttrs = { mode: 0o040755, uid: 0, gid: 0, size: 0, atime: 0, mtime: 0 };
const fileAttrs = { mode: 0o100644, uid: 0, gid: 0, size: FILE.length, atime: 0, mtime: 0 };

const server = new Server(
  { hostKeys: [generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs1", format: "pem" }) as string] },
  (conn) => {
    connections.add(conn);
    conn.on("close", () => connections.delete(conn)).on("error", () => undefined);
    conn.on("authentication", (ctx) => (ctx.method === "password" && ctx.password === PASSWORD ? ctx.accept() : ctx.reject(["password"])));
    let openSessions = 0; // MaxSessions is per connection
    conn.on("ready", () => {
      logins += 1;
      conn.on("session", (accept, reject) => {
        if (openSessions >= maxSessions) {
          refused += 1;
          reject();
          return;
        }
        openSessions += 1;
        sessionsOpened += 1;
        const session = accept();
        session.on("close", () => (openSessions -= 1));
        session.on("exec", (acceptExec, _reject, info) => {
          const ch = acceptExec();
          if (info.command.includes("timeout ")) ran.push(info.command);
          if (info.command.startsWith("rm -f ")) removed += 1;
          ch.resume();
          ch.on("end", () =>
            setTimeout(() => {
              ch.write(info.command === UPLOAD_COMMAND ? "/tmp/.rackmap-x.AbCdEf1234\n" : `${EXEC_STARTED_MARKER}done`);
              ch.exit(0);
              ch.end();
            }, 20),
          );
        });
        session.on("sftp", (acceptSftp) => {
          const sftp = acceptSftp();
          const attrsOf = (p: string) => (p === "/srv" ? dirAttrs : p === "/srv/big.bin" ? fileAttrs : null);
          const stat = (id: number, p: string) => {
            const attrs = attrsOf(p);
            if (attrs) sftp.attrs(id, attrs);
            else sftp.status(id, STATUS_CODE.NO_SUCH_FILE);
          };
          let listed = false;
          sftp.on("REALPATH", (id, p) => sftp.name(id, [{ filename: p, longname: p, attrs: dirAttrs }]));
          sftp.on("LSTAT", stat);
          sftp.on("STAT", stat);
          sftp.on("FSTAT", (id) => sftp.attrs(id, fileAttrs));
          sftp.on("OPENDIR", (id) => {
            listed = false;
            sftp.handle(id, Buffer.from("d"));
          });
          sftp.on("READDIR", (id) => {
            if (listed) return void sftp.status(id, STATUS_CODE.EOF);
            listed = true;
            sftp.name(id, [{ filename: "big.bin", longname: "", attrs: fileAttrs }]);
          });
          sftp.on("OPEN", (id, _p, flags) => (flags & OPEN_MODE.READ ? sftp.handle(id, Buffer.from("f")) : sftp.status(id, STATUS_CODE.FAILURE)));
          sftp.on("READ", (id, _h, offset, length) => {
            const answer = () =>
              offset >= FILE.length ? sftp.status(id, STATUS_CODE.EOF) : sftp.data(id, FILE.subarray(offset, offset + length));
            if (readDelay) setTimeout(answer, readDelay);
            else answer();
          });
          sftp.on("CLOSE", (id) => sftp.status(id, STATUS_CODE.OK));
        });
      });
    });
  },
);

const saved = { pool: env.FILES_SSH_POOL_ENABLED, ttl: env.FILES_SSH_POOL_IDLE_TTL_MS };
const setEnv = (v: Partial<typeof env>) => Object.assign(env, v);
let serverId: number;
let vfs: SshVfs;

async function download(): Promise<string> {
  const stream = await vfs.open("big.bin");
  return sha(new Uint8Array(await new Response(stream).arrayBuffer()));
}
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 10));
  expect(check()).toBe(true);
}

beforeAll(async () => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  const row = await prisma.server.create({
    data: { hostname: "in-process.example.com", ip: "127.0.0.1", username: "ops", sshPort: port, passwordEnc: encryptSecret(PASSWORD) },
  });
  serverId = row.id;
  vfs = new SshVfs({ serverId, basePath: "/srv", maxList: 100, maxReadBytes: FILE.length } as ConstructorParameters<typeof SshVfs>[0]);
});
afterEach(async () => {
  closeFileSshPool();
  readDelay = 0;
  maxSessions = 10;
  setEnv({ FILES_SSH_POOL_ENABLED: saved.pool, FILES_SSH_POOL_IDLE_TTL_MS: saved.ttl });
  await until(() => connections.size === 0);
});
afterAll(async () => {
  server.close();
  await prisma.sshHostKey.deleteMany({ where: { serverId } });
  await prisma.server.deleteMany({ where: { id: serverId } });
});

describe("pooled file connection", () => {
  it("is reused, and replaced after the server drops it", async () => {
    setEnv({ FILES_SSH_POOL_ENABLED: "true" });
    const before = logins;
    await vfs.list("");
    await vfs.list("");
    expect(logins - before).toBe(1);

    for (const c of connections) c.end();
    await until(() => fileSshPoolSize() === 0);
    expect((await vfs.list("")).entries.map((e) => e.name)).toEqual(["big.bin"]);
    expect(logins - before).toBe(2);
  });

  it("recovers when the drop is first noticed by a request", async () => {
    setEnv({ FILES_SSH_POOL_ENABLED: "true" });
    await vfs.list("");
    for (const c of connections) c.end();
    // Straight away: this one may still hit the dying connection, the next must not.
    await vfs.list("").catch(() => undefined);
    await expect(vfs.list("")).resolves.toMatchObject({ entries: [{ name: "big.bin" }] });
  });

  it("keeps one connection when several requests arrive at once", async () => {
    setEnv({ FILES_SSH_POOL_ENABLED: "true" });
    await Promise.all(Array.from({ length: 5 }, () => vfs.list("")));
    expect(fileSshPoolSize()).toBe(1);
    await until(() => connections.size === 1);
  });

  it("does not cut off a download that outlasts the idle time", async () => {
    setEnv({ FILES_SSH_POOL_ENABLED: "true", FILES_SSH_POOL_IDLE_TTL_MS: 100 });
    readDelay = 10;
    const started = Date.now();
    expect(await download()).toBe(sha(FILE));
    expect(Date.now() - started).toBeGreaterThan(200);
    await until(() => fileSshPoolSize() === 0); // idle again: the TTL applies
  });
});

describe("one connection per request (FILES_SSH_POOL_ENABLED=false)", () => {
  it("downloads a whole file, then closes the connection", async () => {
    setEnv({ FILES_SSH_POOL_ENABLED: "false" });
    expect(await download()).toBe(sha(FILE));
    await until(() => connections.size === 0);
  });

  it("closes the connection when the download is cancelled or the file is missing", async () => {
    setEnv({ FILES_SSH_POOL_ENABLED: "false" });
    const reader = (await vfs.open("big.bin")).getReader();
    await reader.read();
    await reader.cancel();
    await until(() => connections.size === 0);
    await expect(vfs.open("missing")).rejects.toThrow();
    await until(() => connections.size === 0);
  });
});

describe("a server at its session limit", { timeout: 30_000 }, () => {
  const script = (client: Client) => execRemoteScript(client, { script: "true\n" });

  it("runs more commands at once than there are sessions", async () => {
    maxSessions = 3;
    refused = 0;
    ran = [];
    const { client } = await connectToServer(serverId);
    const results = await Promise.all(Array.from({ length: 12 }, () => script(client)));
    client.end();
    expect(refused).toBeGreaterThan(0);
    expect(ran).toHaveLength(12); // each exactly once
    expect(results.map((r) => [r.exitCode, r.stdout, r.errorCode])).toEqual(results.map(() => [0, "done", undefined]));
  });

  it("stops waiting for a session when cancelled", async () => {
    maxSessions = 1;
    sessionsOpened = 0;
    ran = [];
    const { client } = await connectToServer(serverId);
    const abort = new AbortController();
    // The upload gets the only session; then none is left for the run.
    const running = execRemoteScript(client, { script: "true\n", signal: abort.signal });
    await until(() => sessionsOpened === 1);
    maxSessions = 0;
    refused = 0;
    await until(() => refused > 0);
    abort.abort();
    maxSessions = 10;
    expect(await running).toMatchObject({ cancelled: true, errorCode: "CANCELLED", stdout: "" });
    expect(ran).toEqual([]);
    client.end();
  });

  it("stops waiting for the upload's session when cancelled", async () => {
    maxSessions = 0;
    refused = 0;
    ran = [];
    const { client } = await connectToServer(serverId);
    const abort = new AbortController();
    const running = execRemoteScript(client, { script: "true\n", signal: abort.signal });
    await until(() => refused > 0);
    const started = Date.now();
    abort.abort();
    expect(await running).toMatchObject({ cancelled: true, errorCode: "CANCELLED" });
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(ran).toEqual([]);
    client.end();
  });

  it("still removes the staged script once a session is free", async () => {
    maxSessions = 1;
    sessionsOpened = 0;
    removed = 0;
    const { client } = await connectToServer(serverId);
    const abort = new AbortController();
    const running = execRemoteScript(client, { script: "true\n", signal: abort.signal });
    await until(() => sessionsOpened === 1);
    maxSessions = 0;
    refused = 0;
    await until(() => refused > 0);
    abort.abort();
    // Nothing is free: the result does not wait for the removal...
    expect(await running).toMatchObject({ errorCode: "CANCELLED" });
    expect(removed).toBe(0);
    // ...which goes through later.
    maxSessions = 10;
    await until(() => removed === 1);
    client.end();
  });
});
