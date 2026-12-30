import { describe, it, expect } from "vitest";
import { Writable } from "node:stream";
import { SshVfs, isSymbolicLinkMode, toSftpError, writeSftpBuffer } from "../lib/files/ssh.js";
import { VfsUnavailableError } from "../lib/files/types.js";

/**
 * Pure-shape unit tests for the ssh adapter's exported helpers. These are the
 * two functions whose correctness can be decided from a canned `Stats` object
 * or a canned sftp error WITHOUT a live SSH connection — which is the exact
 * situation in CI (no reachable sshd), so they earn their keep here. The wire
 * path (`withSftp`, the jail over sftp, the write/rename flows) is exercised by
 * whatever integration harness the operator's env can run, and is honestly NOT
 * covered by this file.
 */

describe("isSymbolicLinkMode", () => {
  const S_IFLNK = 0o120000;
  const S_IFREG = 0o100000;
  const S_IFDIR = 0o040000;

  it("detects the symlink mode nibble", () => {
    expect(isSymbolicLinkMode({ mode: S_IFLNK | 0o777 })).toBe(true);
  });
  it("rejects regular files and directories", () => {
    expect(isSymbolicLinkMode({ mode: S_IFREG | 0o644 })).toBe(false);
    expect(isSymbolicLinkMode({ mode: S_IFDIR | 0o755 })).toBe(false);
  });
  it("uses isSymbolicLink() when the server provides it", () => {
    expect(isSymbolicLinkMode({ isSymbolicLink: () => true })).toBe(true);
    expect(isSymbolicLinkMode({ isSymbolicLink: () => false })).toBe(false);
  });
  it("ORs the two signals: either shape saying SYMLINK wins (safe direction)", () => {
    // A server whose isSymbolicLink() says false while mode carries S_IFLNK is a
    // lying/shimmed server; refusing to classify it as a file is the only safe
    // answer, and the jail refuses links anyway. Deliberate: false-negative here
    // = following a link; false-positive here = a row labelled "link".
    expect(isSymbolicLinkMode({ mode: S_IFLNK, isSymbolicLink: () => false })).toBe(true);
  });
  it("an absent mode and no isSymbolicLink is not a symlink", () => {
    expect(isSymbolicLinkMode({})).toBe(false);
  });
  it("ignores the permission bits", () => {
    expect(isSymbolicLinkMode({ mode: S_IFREG | 0o777 })).toBe(false);
    expect(isSymbolicLinkMode({ mode: S_IFLNK })).toBe(true);
  });
});

describe("toSftpError — status codes are normalised, Vfs mapping lives in sftpFailure", () => {
  // `toSftpError` turns anything the wire threw into the adapter-internal
  // SftpError(status) OR, for message-carrying errors, straight onto the right
  // status; the adapter's own failure path then maps statuses onto the public
  // Vfs error kinds. The contract worth testing here: a numeric ssh2 status is
  // PRESERVED (never laundered into a generic error), and a non-error value
  // still yields an Error the route can map to a status.
  const mk = (code: number, message = "raw sftp") => Object.assign(new Error(message), { code });

  it("preserves a numeric sftp status code", () => {
    const mapped = toSftpError(mk(2));
    expect(mapped).toBeInstanceOf(Error);
    expect((mapped as unknown as { code: unknown }).code).toBe(2);
  });
  it("derives the status from the message when ssh2 carries no code", () => {
    expect((toSftpError(new Error("No such file")) as unknown as { code: number }).code).toBe(2);
    expect((toSftpError(new Error("Permission denied")) as unknown as { code: number }).code).toBe(3);
    expect((toSftpError(new Error("Operation unsupported")) as unknown as { code: number }).code).toBe(8);
    expect((toSftpError(new Error("Connection lost")) as unknown as { code: number }).code).toBe(6);
  });
  it("an unrecognisable value becomes a VfsUnavailableError, never a bare throw", () => {
    expect(toSftpError("mystery")).toBeInstanceOf(VfsUnavailableError);
    expect(toSftpError(undefined)).toBeInstanceOf(Error);
  });
});

/**
 * `writeSftpBuffer` — regression coverage for a bug that hung every file write.
 *
 * ssh2's `WriteStream._final()` calls `destroy()` before running its callback
 * (`lib/protocol/SFTP.js`: `if (this.autoClose) this.destroy(); cb();`), and
 * the stream is built with `emitClose: false, autoDestroy: false`, so Node
 * never emits `"finish"` or its own `"close"`. The `"close"` that DOES arrive
 * comes from ssh2 itself (`closeStream()` → `stream.emit('close')` once the
 * server has acknowledged `close(handle)`). An implementation that awaits
 * `"finish"` therefore NEVER settles: the bytes reach the far host, the DB
 * version row is committed, and the HTTP response is never sent.
 *
 * These fakes reproduce that contract without a live sshd, which is what CI has.
 */
describe("writeSftpBuffer", () => {
  type StreamBehaviour = "ssh2" | "silent" | "truncated" | "plain";

  function fakeSftp(behaviour: StreamBehaviour) {
    const payloadChunks: Buffer[] = [];

    class FakeWriteStream extends Writable {
      /** ssh2's own property: bytes the server has acknowledged, not local ones. */
      bytesWritten = 0;
      private readonly stall: boolean;
      constructor() {
        // ssh2's ctor forces these two, which is the whole reason 'finish' is lost.
        super({ autoDestroy: false, emitClose: false });
        this.stall = behaviour === "silent";
      }
      override _write(chunk: Buffer, _enc: string, cb: (err?: Error) => void) {
        payloadChunks.push(Buffer.from(chunk));
        if (this.stall) return; // write never acknowledged: no finish, no error, no close
        this.bytesWritten += chunk.length;
        cb();
      }
      override _final(cb: () => void) {
        if (behaviour === "truncated") this.bytesWritten = 4; // severed mid-transfer
        if (behaviour !== "plain") this.destroy(); // ssh2's autoClose behaviour
        cb();
      }
      override _destroy(err: Error | null, cb: (err?: Error | null) => void) {
        // ssh2's closeStream(): close the remote handle, then emit 'close' by hand.
        cb(err);
        if (behaviour !== "plain") this.emit("close");
      }
    }

    const stream = new FakeWriteStream();
    // `writeSftpBuffer` only needs createWriteStream: ssh2 reports channel
    // failures on the SFTP wrapper rather than the stream, which it cannot see.
    const sftp = { createWriteStream: () => stream as never };
    return { sftp, chunks: () => Buffer.concat(payloadChunks) };
  }

  it("resolves when ssh2 destroys the stream inside _final and only emits 'close'", async () => {
    const { sftp, chunks } = fakeSftp("ssh2");
    await expect(writeSftpBuffer(sftp, "/remote/f.txt", Buffer.from("hello world"))).resolves.toBeUndefined();
    expect(chunks().toString()).toBe("hello world"); // the payload really was handed over
  });

  it("rejects when the write is never acknowledged, instead of hanging forever", async () => {
    const { sftp } = fakeSftp("silent");
    await expect(writeSftpBuffer(sftp, "/remote/f.txt", Buffer.from("hello"), { idleTimeoutMs: 60 })).rejects.toThrow(
      /stalled/i,
    );
  });

  it("rejects when the stream closes having acknowledged only part of the payload", async () => {
    const { sftp } = fakeSftp("truncated");
    await expect(writeSftpBuffer(sftp, "/remote/f.txt", Buffer.from("hello world"))).rejects.toThrow(
      /closed after 4 of 11 bytes/,
    );
  });

  it("also resolves for an ordinary Node Writable that emits 'finish'", async () => {
    const { sftp, chunks } = fakeSftp("plain");
    await writeSftpBuffer(sftp, "/remote/f.txt", Buffer.from("abc"));
    expect(chunks().toString()).toBe("abc");
  });
});

describe("modification times", () => {
  // sftp sends whole seconds; read as milliseconds they all land in January 1970.
  const SECONDS = 1_798_624_800;
  const ISO = new Date(SECONDS * 1000).toISOString();
  const attrs = (mode: number): { mode: number; mtime: number | undefined; size: number; isDirectory: () => boolean; isFile: () => boolean } => ({
    mode, mtime: SECONDS, size: 3,
    isDirectory: () => (mode & 0o170000) === 0o040000,
    isFile: () => (mode & 0o170000) === 0o100000,
  });
  const tree: Record<string, ReturnType<typeof attrs>> = {
    "/srv": attrs(0o040755), "/srv/dir": attrs(0o040755), "/srv/file.txt": attrs(0o100644),
    "/srv/link": attrs(0o120777), "/srv/pipe": attrs(0o010644), "/srv/undated": { ...attrs(0o100644), mtime: undefined },
  };
  type Cb = (err: unknown, value?: unknown) => void;
  const sftp = {
    realpath: (p: string, cb: Cb) => cb(null, p),
    lstat: (p: string, cb: Cb) => cb(null, tree[p]),
    readlink: (_p: string, cb: Cb) => cb(null, "file.txt"),
    readdir: (_p: string, cb: Cb) => cb(null, Object.keys(tree).slice(1).map((p) => ({ filename: p.slice(5), longname: "", attrs: tree[p] }))),
  };
  const vfs = new SshVfs({ serverId: 1, basePath: "/srv", maxList: 100 } as ConstructorParameters<typeof SshVfs>[0]);
  Object.assign(vfs, { withSftp: (fn: (s: typeof sftp) => unknown) => fn(sftp) });

  it("are real dates for every kind of listed entry, and null when not sent", async () => {
    const { entries } = await vfs.list("");
    expect(Object.fromEntries(entries.map((e) => [e.path, e.mtime]))).toEqual({ dir: ISO, "file.txt": ISO, link: ISO, pipe: ISO, undated: null });
  });
  it("are real dates in stat, including the root itself", async () => {
    expect((await vfs.stat("file.txt"))?.mtime).toBe(ISO);
    expect((await vfs.stat(""))?.mtime).toBe(ISO);
  });
});
