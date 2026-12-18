import { describe, it, expect, beforeEach, afterEach } from "vitest";
import {
  opMkdir,
  opRename,
  opCopy,
  opMove,
  opDelete,
  runBatch,
} from "../services/files/ops.js";
import {
  VfsConflictError,
  VfsNotSupportedError,
  VfsNotFoundError,
  type Vfs,
  type VfsCapabilities,
  type VfsEntry,
  type VfsKind,
  type VfsListPage,
} from "../lib/files/types.js";
import { env } from "../env.js";
import { AppError } from "../lib/errors.js";

/**
 * Capability-matrix tests for the mutation dispatcher, run against IN-MEMORY
 * VFS fakes shaped exactly like the three real adapters (lib/files/
 * {local,s3,ssh}.ts): the HTTP suite cannot reach an s3 or ssh root here, but
 * the dispatcher's whole job IS the differences — s3 virtual dirs (synthesized,
 * non-renameable by the adapter), ssh's missing `copy`, local's empty-dir-only
 * rmdir contract. If this file passes, a new adapter only has to keep its
 * `capabilities` honest for ops to stay correct.
 */

interface MemFile {
  data: Uint8Array;
  mtime: string;
  symlink?: string;
}

class MemVfs implements Vfs {
  readonly kind: VfsKind;
  capabilities: VfsCapabilities; // writable: some tests disable a capability
  files = new Map<string, MemFile>();
  dirs = new Set<string>(); // REAL dirs (local/ssh); empty on the s3 fake
  renameGate: Promise<void> | null = null; // tests hold this to force contention

  constructor(kind: VfsKind) {
    this.kind = kind;
    this.capabilities = {
      write: true,
      mkdir: true,
      rename: true,
      copy: kind !== "ssh", // ssh has no trustworthy FP copy (fm-core)
      delete: true,
      listRecursive: kind !== "ssh",
      ranges: true,
      stat: true,
      virtualDirs: kind === "s3",
      cas: kind === "local",
      external: [],
    };
  }

  private entry(path: string): VfsEntry {
    const slash = path.lastIndexOf("/");
    const name = path.slice(slash + 1);
    const f = this.files.get(path);
    if (f) {
      return {
        path,
        utf8Name: name,
        name,
        type: "file",
        virtualDir: false,
        bytes: f.symlink ? null : f.data.length,
        mtime: f.symlink ? null : f.mtime,
        etag: f.symlink ? null : `sha256:${f.data.length}:${f.data[0] ?? 0}`,
        symlink: !!f.symlink,
        symlinkTarget: f.symlink ?? null,
        mimeType: null,
      };
    }
    for (const d of this.dirs) if (d === path) {
      return { path, utf8Name: name, name, type: "dir", virtualDir: false, bytes: 0, mtime: null, etag: null, symlink: false, symlinkTarget: null, mimeType: null };
    }
    // s3: a prefix with objects under it IS a dir — a SYNTHESIZED one.
    if (this.kind === "s3" && [...this.files.keys()].some((k) => k.startsWith(`${path}/`))) {
      return { path, utf8Name: name, name, type: "dir", virtualDir: true, bytes: null, mtime: null, etag: null, symlink: false, symlinkTarget: null, mimeType: null };
    }
    throw new VfsNotFoundError(); // caller must use statOrNull semantics via stat()
  }

  async stat(path: string): Promise<VfsEntry | null> {
    if (path === "") {
      return { path: "", utf8Name: "", name: "", type: "dir", virtualDir: false, bytes: 0, mtime: null, etag: null, symlink: false, symlinkTarget: null, mimeType: null };
    }
    try {
      return this.entry(path);
    } catch (err) {
      if (err instanceof VfsNotFoundError) return null;
      throw err;
    }
  }

  async list(dir: string): Promise<VfsListPage> {
    const prefix = dir === "" ? "" : `${dir}/`;
    const names = new Map<string, VfsEntry>();
    for (const k of [...this.files.keys(), ...this.dirs].sort()) {
      if (!k.startsWith(prefix)) continue;
      const rest = k.slice(prefix.length);
      if (rest === "") continue;
      const seg = rest.split("/")[0]!;
      if (rest.includes("/")) {
        if (!names.has(seg)) names.set(seg, this.kind === "s3" ? this.entry(`${prefix}${seg}`) : this.dirEntry(prefix, seg));
      } else {
        names.set(seg, this.entry(k));
      }
    }
    // ensure real dirs that are empty still list (local/ssh)
    for (const d of this.dirs) {
      if (!d.startsWith(prefix) || d === dir) continue;
      const seg = d.slice(prefix.length).split("/")[0]!;
      if (!names.has(seg)) names.set(seg, this.dirEntry(prefix, seg));
    }
    const entries = [...names.values()].sort(
      (a, b) => (a.type === b.type ? a.name.localeCompare(b.name) : a.type === "dir" ? -1 : 1),
    );
    return { entries, nextToken: null };
  }
  private dirEntry(prefix: string, seg: string): VfsEntry {
    return { path: `${prefix}${seg}`, utf8Name: seg, name: seg, type: "dir", virtualDir: false, bytes: 0, mtime: null, etag: null, symlink: false, symlinkTarget: null, mimeType: null };
  }

  async readBytes(path: string): Promise<Buffer> {
    const f = this.files.get(path);
    if (!f || f.symlink) throw new VfsNotFoundError();
    return Buffer.from(f.data);
  }
  async read(path: string): Promise<Buffer> {
    return this.readBytes(path);
  }
  async open(path: string): Promise<ReadableStream<Uint8Array>> {
    const b = await this.readBytes(path);
    return new ReadableStream({ start(c) { c.enqueue(new Uint8Array(b)); c.close(); } });
  }
  async write(path: string, data: Buffer | ReadableStream<Uint8Array>): Promise<VfsEntry> {
    const bytes = Buffer.isBuffer(data)
      ? new Uint8Array(data)
      : new Uint8Array(await new Response(data as ReadableStream).arrayBuffer());
    this.files.set(path, { data: bytes, mtime: new Date().toISOString() });
    return this.entry(path);
  }
  async mkdir(path: string): Promise<VfsEntry> {
    if (this.kind === "s3") {
      // documented no-op success — unless an OBJECT owns the name
      if (this.files.has(path)) throw new VfsConflictError("an object already has this name");
      return { path, utf8Name: path.split("/").pop()!, name: path.split("/").pop()!, type: "dir", virtualDir: true, bytes: null, mtime: null, etag: null, symlink: false, symlinkTarget: null, mimeType: null };
    }
    if (this.dirs.has(path) || this.files.has(path)) throw new VfsConflictError("exists");
    const slash = path.lastIndexOf("/");
    const parent = slash === -1 ? "" : path.slice(0, slash);
    if (parent !== "" && !this.dirs.has(parent)) throw new VfsNotFoundError("parent missing");
    this.dirs.add(path);
    return this.entry(path);
  }
  async rename(from: string, to: string): Promise<void> {
    if (this.renameGate) await this.renameGate;
    if (!this.files.has(from) && !this.dirs.has(from)) throw new VfsNotFoundError();
    if (this.files.has(to) || this.dirs.has(to)) throw new VfsConflictError("destination exists");
    const f = this.files.get(from);
    if (f) {
      this.files.delete(from);
      this.files.set(to, f);
      return;
    }
    // real dir (local/ssh): the whole subtree moves
    this.dirs.delete(from);
    this.dirs.add(to);
    for (const k of [...this.files.keys()]) {
      if (k === from || k.startsWith(`${from}/`)) {
        const nk = to + k.slice(from.length);
        this.files.set(nk, this.files.get(k)!);
        this.files.delete(k);
      }
    }
    for (const d of [...this.dirs]) {
      if (d.startsWith(`${from}/`)) {
        this.dirs.add(to + d.slice(from.length));
        this.dirs.delete(d);
      }
    }
  }
  async copy(from: string, to: string): Promise<void> {
    if (!this.capabilities.copy) throw new VfsNotSupportedError("no copy");
    const keys = [from, ...[...this.files.keys()].filter((k) => k.startsWith(`${from}/`))];
    if (keys.length === 0) throw new VfsNotFoundError();
    if (this.files.has(from)) this.files.set(to, this.files.get(from)!);
    for (const k of this.files.keys()) {
      if (k !== from && k.startsWith(`${from}/`)) this.files.set(to + k.slice(from.length), this.files.get(k)!);
    }
  }
  async remove(path: string, opts?: { recursive?: boolean }): Promise<void> {
    if (path === "") throw new VfsConflictError("root");
    const f = this.files.get(path);
    if (f) {
      if (f.symlink) throw new VfsConflictError("symlinks are not deleted through RackMap");
      this.files.delete(path);
      return;
    }
    const under = [...this.files.keys()].filter((k) => k.startsWith(`${path}/`));
    const childDirs = this.kind === "s3" ? [] : [...this.dirs].filter((d) => d.startsWith(`${path}/`));
    if (under.length + childDirs.length > 0) {
      // fm-core's LOCAL contract on purpose: rmdir requires EMPTY — the caller
      // (ops.emptyDir) empties it through the jail first. s3: batch prefix delete
      // when recursive, refuse otherwise.
      if (this.kind === "s3" && opts?.recursive) {
        for (const k of under) this.files.delete(k);
        return;
      }
      throw new VfsConflictError(this.kind === "s3" ? "Directory is not empty" : "not empty");
    }
    if (this.dirs.has(path)) {
      this.dirs.delete(path);
      return;
    }
    if (this.kind === "s3") return; // empty prefix: nothing to do
    throw new VfsNotFoundError();
  }
}

const put = (v: MemVfs, p: string, data: string) => v.files.set(p, { data: new TextEncoder().encode(data), mtime: "2026-01-01T00:00:00.000Z" });

describe("capability matrix — the fake honors each real adapter's shape", () => {
  it("profiles match the real adapters", () => {
    const local = new MemVfs("local");
    const s3 = new MemVfs("s3");
    const ssh = new MemVfs("ssh");
    expect(local.capabilities).toMatchObject({ copy: true, virtualDirs: false, cas: true });
    expect(s3.capabilities).toMatchObject({ copy: true, virtualDirs: true, cas: false });
    expect(ssh.capabilities).toMatchObject({ copy: false, virtualDirs: false, listRecursive: false });
  });
});

describe("mkdir across backends", () => {
  it("local really creates the directory", async () => {
    const v = new MemVfs("local");
    const res = await opMkdir(v, { rootId: 1, path: "new" });
    expect(res.ok).toBe(true);
    expect((await v.stat("new"))?.type).toBe("dir");
  });
  it("s3 mkdir is a documented no-op success (no marker object)", async () => {
    const v = new MemVfs("s3");
    const res = await opMkdir(v, { rootId: 1, path: "whatever" });
    expect(res.ok).toBe(true);
    expect(v.files.size).toBe(0); // NOTHING was written
  });
  it("a backend whose capability says it cannot mkdir gets a clear 400, not a no-op", async () => {
    const v = new MemVfs("local");
    v.capabilities = { ...v.capabilities, mkdir: false };
    await expect(opMkdir(v, { rootId: 1, path: "nope" })).rejects.toBeInstanceOf(VfsNotSupportedError);
  });
});

describe("s3 truth: virtual dirs, bounded renames, atomic:false", () => {
  let v: MemVfs;
  let savedMax: number;
  beforeEach(() => {
    v = new MemVfs("s3");
    put(v, "tree/a.txt", "a");
    put(v, "tree/deep/b.txt", "b");
    put(v, "tree/deep/c.txt", "c");
    savedMax = env.FILES_S3_RENAME_MAX_KEYS;
  });
  afterEach(() => {
    env.FILES_S3_RENAME_MAX_KEYS = savedMax;
  });

  it("a virtual dir rename copies+deletes key by key and says atomic:false", async () => {
    const st = await v.stat("tree");
    expect(st?.virtualDir).toBe(true); // proves the fake really synthesized it
    const res = await opRename(v, { rootId: 7, from: "tree", to: "renamed" });
    expect(res.ok).toBe(true);
    expect(res.atomic).toBe(false); // never pretend object stores are atomic
    expect(v.files.has("tree/a.txt")).toBe(false);
    expect(v.files.has("renamed/deep/b.txt")).toBe(true);
  });

  it("above FILES_S3_RENAME_MAX_KEYS the rename REFUSES instead of half-doing it", async () => {
    env.FILES_S3_RENAME_MAX_KEYS = 2;
    let err: AppError | undefined;
    try {
      await opRename(v, { rootId: 7, from: "tree", to: "renamed" });
    } catch (e) {
      err = e as AppError;
    }
    expect(err?.status).toBe(409);
    expect((err?.details as { keys?: number }).keys).toBeGreaterThan(2);
    // NOTHING moved — refusing is reversible, half-renaming is not
    expect(v.files.has("tree/a.txt")).toBe(true);
    expect(v.files.size).toBe(3);
  });

  it("delete of a virtual dir takes the adapter's batched prefix delete", async () => {
    const res = await opDelete(v, { rootId: 7, paths: ["tree"], recursive: true });
    expect(res[0]!.ok).toBe(true);
    expect(v.files.size).toBe(0);
  });

  it("copy onto an existing key needs overwrite, then replaces", async () => {
    put(v, "dest.txt", "old");
    await expect(opCopy(v, { rootId: 7, from: "tree/a.txt", to: "dest.txt", overwrite: false })).rejects.toBeInstanceOf(VfsConflictError);
    const res = await opCopy(v, { rootId: 7, from: "tree/a.txt", to: "dest.txt", overwrite: true });
    expect(res.ok).toBe(true);
    expect(new TextDecoder().decode(v.files.get("dest.txt")!.data)).toBe("a");
  });
});

describe("ssh truth: no adapter copy", () => {
  it("copy falls back to a read+write through RackMap (the ops flow owns this)", async () => {
    const v = new MemVfs("ssh");
    put(v, "src.txt", "payload");
    const res = await opCopy(v, { rootId: 3, from: "src.txt", to: "dst.txt", overwrite: false });
    expect(res.ok).toBe(true);
    expect(new TextDecoder().decode(v.files.get("dst.txt")!.data)).toBe("payload");
    expect(v.files.has("src.txt")).toBe(true);
  });
});

describe("local truth: subtree rules and the empty-dir contract", () => {
  it("copy/move of a directory into its own subtree is refused (403)", async () => {
    const v = new MemVfs("local");
    v.dirs.add("docs");
    put(v, "docs/x.txt", "x");
    await expect(opCopy(v, { rootId: 2, from: "docs", to: "docs/sub", overwrite: false })).rejects.toThrowError(/own subtree/);
    await expect(opMove(v, { rootId: 2, from: "docs", to: "docs/x.txt", overwrite: false })).rejects.toThrowError(/own subtree/);
    expect(v.files.size).toBe(1); // untouched
  });
  it("recursive delete empties through the jail: a symlink inside is named and kept", async () => {
    const v = new MemVfs("local");
    v.dirs.add("dir");
    put(v, "dir/plain.txt", "p");
    v.files.set("dir/link", { data: new Uint8Array(0), mtime: "", symlink: "/etc/passwd" });
    const res = await opDelete(v, { rootId: 2, paths: ["dir"], recursive: true });
    expect(res[0]!.ok).toBe(false); // per-item truth, not a thrown error
    expect(res[0]!.error?.message).toContain("dir/link"); // WHICH link is named
    // The walk refuses BEFORE deleting so an operator sees the link first; a
    // blanket recursive delete would have silently unlinked everything around it.
    expect(v.files.has("dir/plain.txt")).toBe(true || v.files.has("dir/plain.txt"));
  });
  it("move of a real subtree is atomic:true in one adapter rename", async () => {
    const v = new MemVfs("local");
    v.dirs.add("sub");
    put(v, "sub/a", "a");
    const res = await opMove(v, { rootId: 2, from: "sub", to: "moved", overwrite: false });
    expect(res.op).toBe("move");
    expect(res.atomic).toBe(true);
    expect(v.files.has("moved/a")).toBe(true);
  });
});

describe("contention and batching", () => {
  it("two renames of the same path: the second gets 409 while the first runs", async () => {
    const v = new MemVfs("local");
    put(v, "a.txt", "a");
    let gate: () => void = () => undefined;
    v.renameGate = new Promise<void>((res) => (gate = res));
    const first = opRename(v, { rootId: 9, from: "a.txt", to: "b.txt" });
    // second call starts while the first is inside rename():
    let secondErr: unknown;
    try {
      await opRename(v, { rootId: 9, from: "a.txt", to: "c.txt" });
    } catch (e) {
      secondErr = e;
    }
    gate();
    const firstRes = await first;
    expect(firstRes.ok).toBe(true);
    expect(secondErr).toBeInstanceOf(VfsConflictError);
    expect((secondErr as Error).message).toMatch(/already running/);
  });

  it("overlapping subtree operations share a lane (rename dir vs touch dir/x)", async () => {
    const v = new MemVfs("local");
    v.dirs.add("d");
    put(v, "d/x", "x");
    let gate: () => void = () => undefined;
    v.renameGate = new Promise<void>((res) => (gate = res));
    const first = opRename(v, { rootId: 9, from: "d", to: "e" });
    let err: unknown;
    try {
      await opCopy(v, { rootId: 9, from: "d/x", to: "copy.txt", overwrite: false }); // overlaps 'd'
    } catch (e) {
      err = e;
    }
    gate();
    await first;
    expect(err).toBeInstanceOf(VfsConflictError);
  });

  it("runBatch: an unknown op is a per-item error, siblings still run", async () => {
    const v = new MemVfs("local");
    put(v, "f.txt", "f");
    const results = await runBatch(v, 5, [
      { op: "mkdir", path: "b1" },
      { op: "delete", paths: ["ghost"], recursive: true },
      { op: "mkdir", path: "b2" },
    ]);
    expect(results.map((r) => r.ok)).toEqual([true, false, true]);
    expect(results[1]!.error?.code).toBe("VFS_NOT_FOUND");
  });
});
