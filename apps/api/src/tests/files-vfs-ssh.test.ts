import { describe, it, expect } from "vitest";
import { isSymbolicLinkMode, toSftpError } from "../lib/files/ssh.js";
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
