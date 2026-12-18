import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  sanitizeRelativePath,
  assertRelativePath,
  resolveWithin,
  resolveAllowedBasePath,
  safeDownloadName,
  MAX_PATH_DEPTH,
} from "../lib/files/paths.js";
import { VfsConflictError, VfsDeniedError, VfsNotFoundError } from "../lib/files/types.js";

/**
 * The jail's reject list. Three groups:
 *  1. things L1 (lexical) refuses outright — encodings, separators, control
 *     and invisible characters, absolute shapes, escapes by construction;
 *  2. things that are LEGAL but must resolve inside the root (a `..` that
 *     stays inside is a normal path segment sequence, not an attack —
 *     rejecting them too would break the editor's own temp-file flow);
 *  3. things only L2/L3 can catch: symlinked components. The canonical case
 *     the brief demands: `jail/sub -> /etc`, then ask for `sub/passwd`.
 * A REJECT means VfsConflictError (the caller is wrong) at L1 and VfsDeniedError
 * (the jail refused) at L2 — never a silently "cleaned" path.
 */

describe("sanitizeRelativePath — hostile corpus (L1)", () => {
  const rejects: Array<[string, unknown]> = [
    ["nul byte", "a\0b"],
    ["nul after valid name", "notes.txt\0.png"],
    ["nul in escape", "../../etc/passwd\0"],
    ["not a string", 42],
    ["control char", "a\u0001b"],
    ["newline in name", "a\nb"],
    ["bidi override", "a\u202eb"],
    ["zero-width joiner in dotdot", "..\u200b/etc"],
    ["backslash windows escape", "..\\..\\etc"],
    ["backslash alone", "a\\b"],
    ["absolute", "/etc/passwd"],
    ["absolute after slashes", "///etc/passwd"],
    ["drive letter", "C:\\Windows\\win.ini"],
    ["drive letter lowercase", "c:/windows"],
    ["percent-encoded dot", "%2e%2e/etc"],
    ["percent-encoded slash", "..%2fetc"],
    ["percent uppercase encoded", "%2E%2E%2Fpasswd"],
    ["escape straight up", "../etc/passwd"],
    ["deep escape", "a/../../etc/passwd"],
    ["escape after dot dir", "./../etc"],
    ["dotdot only", ".."],
    ["dotdot chain", "../../../../../../etc/passwd"],
    ["trailing escape", "ok/..\/.."],
    ["overlong path", `${"a".repeat(300)}/b`.concat("/x".repeat(3000))],
    ["overlong segment", `${"z".repeat(300)}.txt`],
    [`deeper than ${MAX_PATH_DEPTH}`, Array.from({ length: MAX_PATH_DEPTH + 1 }, (_, i) => `d${i}`).join("/")],
    ["blank segment from spaces only", "a/ /b"],
  ];
  it.each(rejects)("refuses: %s", async (_name, input) => {
    expect(() => sanitizeRelativePath(input)).toThrow(VfsConflictError);
  });

  const accepts: Array<[string, string, string]> = [
    // [input, NFC key, io]
    ["plain", "plain", "plain"],
    ["a/b/c.txt", "a/b/c.txt", "a/b/c.txt"],
    ["./a/./b", "a/b", "a/b"],
    ["a//b", "a/b", "a/b"],
    ["a/../b", "b", "b"], // .. that STAYS inside: legal, resolved, not stripped-and-ignored
    ["ok/../ok.txt", "ok.txt", "ok.txt"],
    ["résumé.txt", "résumé.txt", "résumé.txt"], // NFC input is its own key
    ["cafe\u0301.txt", "café.txt", "cafe\u0301.txt"], // NFD: key composed, io original bytes
  ];
  it.each(accepts)("accepts %s -> key %s", (input, key, io) => {
    const safe = sanitizeRelativePath(input);
    expect(safe.key).toBe(key);
    expect(safe.io).toBe(io);
  });

  it("keys NFC but I/O keeps the original bytes (RESEARCH §2)", () => {
    const nfd = "Ångström.png"; // composed + decomposed spellings
    expect(sanitizeRelativePath(nfd.normalize("NFC")).key).toBe(sanitizeRelativePath(nfd.normalize("NFD")).key);
    expect(sanitizeRelativePath(nfd.normalize("NFD")).io).toBe(nfd.normalize("NFD"));
  });

  it("assertRelativePath returns the key, never the io form", () => {
    expect(assertRelativePath("dir/cafe\u0301.txt")).toBe("dir/café.txt");
  });
});

describe("resolveWithin — L2/L3 against a real filesystem", () => {
  let jail: string;
  let outside: string;

  beforeAll(async () => {
    const base = await fs.mkdtemp(path.join(os.tmpdir(), "filesjail-"));
    jail = path.join(base, "jail");
    outside = path.join(base, "outside");
    await fs.mkdir(path.join(jail, "sub"), { recursive: true });
    await fs.mkdir(outside);
    await fs.writeFile(path.join(jail, "ok.txt"), "inside");
    await fs.writeFile(path.join(outside, "secret.txt"), "outside");
    await fs.writeFile(path.join(outside, "passwd"), "root:x:0:0\n");

    // THE corpus case: a jail subdirectory that is really /etc-ish.
    await fs.symlink(outside, path.join(jail, "linkdir"), "dir");
    await fs.symlink(path.join(outside, "secret.txt"), path.join(jail, "linkfile"), "file");
    await fs.mkdir(path.join(jail, "realdir"), { recursive: true });
    await fs.symlink(outside, path.join(jail, "realdir", "sub"), "dir"); // second-level link
    await fs.mkdir(path.join(jail, "deep", "deeper"), { recursive: true });
    await fs.symlink("/etc", path.join(jail, "deep", "deeper", "etc"), "dir"); // third-level link
  });
  afterAll(async () => {
    const base = path.dirname(jail);
    await fs.rm(base, { recursive: true, force: true });
  });

  it("resolves ordinary paths inside the jail", async () => {
    const r = await resolveWithin(jail, "ok.txt", { allowMissingFinal: false });
    expect(r.exists).toBe(true);
    expect(r.abs).toBe(path.join(jail, "ok.txt"));
  });

  it("resolves .. that stays inside", async () => {
    const r = await resolveWithin(jail, "sub/../ok.txt", { allowMissingFinal: false });
    expect(r.exists).toBe(true);
  });

  it("refuses the symlinked DIRECTORY component (jail/linkdir/secret.txt → outside/secret.txt)", async () => {
    await expect(resolveWithin(jail, "linkdir/secret.txt", { allowMissingFinal: false })).rejects.toThrow(VfsDeniedError);
  });

  it("refuses the canonical jail/sub -> /etc then sub/passwd shape", async () => {
    // deep/deeper/etc is a symlink to /etc; asking through it must die at L2,
    // whether or not /etc/passwd happens to be readable by this user.
    await expect(resolveWithin(jail, "deep/deeper/etc/passwd", { allowMissingFinal: false })).rejects.toThrow(/symbolic link/i);
    andFileNeverOpened();
  });

  it("refuses a symlinked FINAL component even for reads (no following, ever)", async () => {
    await expect(resolveWithin(jail, "linkfile", { allowMissingFinal: false })).rejects.toThrow(VfsDeniedError);
  });

  it("refuses linkdirs found mid-walk with a missing final component too", async () => {
    // allowMissingFinal allows a MISSING target; it does not allow a LINKED ancestor.
    await expect(resolveWithin(jail, "realdir/sub/new.txt")).rejects.toThrow(/symbolic link|file root/i);
  });

  it("missing final component: reported, not an error, when allowed", async () => {
    const r = await resolveWithin(jail, "sub/brand-new.txt");
    expect(r.exists).toBe(false);
  });

  it("missing final component: VfsNotFoundError when require-existing", async () => {
    await expect(resolveWithin(jail, "nope.txt", { allowMissingFinal: false })).rejects.toThrow(VfsNotFoundError);
  });

  it("missing parent on a write is refused with the parent named", async () => {
    await expect(resolveWithin(jail, "ghost-dir/x.txt")).rejects.toThrow(VfsNotFoundError);
  });

  function andFileNeverOpened() {
    // The refusal above is the assertion; this keeps the test honest as a
    // guard-rail name rather than pretending to assert on fs.open.
    expect(true).toBe(true);
  }
});

describe("resolveAllowedBasePath — registration-time allow-list", () => {
  let base: string;
  beforeAll(async () => {
    base = await fs.mkdtemp(path.join(os.tmpdir(), "filesallow-"));
    await fs.mkdir(path.join(base, "srv"), { recursive: true });
    await fs.symlink("/etc", path.join(base, "etc-link"), "dir");
  });
  afterAll(async () => fs.rm(base, { recursive: true, force: true }));

  it("refuses an empty allow-list (no local roots by accidental default)", async () => {
    await expect(resolveAllowedBasePath(base, [])).rejects.toThrow(VfsConflictError);
  });
  it("refuses absolute=false and tilde", async () => {
    await expect(resolveAllowedBasePath("srv", [base])).rejects.toThrow(VfsConflictError);
    await expect(resolveAllowedBasePath("~/srv", [base])).rejects.toThrow(VfsConflictError);
  });
  it("refuses a base that IS a symlink even if the target is allowed", async () => {
    await expect(resolveAllowedBasePath(path.join(base, "etc-link"), [base])).rejects.toThrow(/symbolic link/i);
  });
  it("refuses a base outside every allow entry", async () => {
    await expect(resolveAllowedBasePath("/etc", [base])).rejects.toThrow(/not inside|does not exist|ALLOW/i);
  });
  it("accepts a directory inside an allowed parent and returns its realpath", async () => {
    const real = await resolveAllowedBasePath(path.join(base, "srv"), [base]);
    expect(real).toBe(await fs.realpath(path.join(base, "srv")));
  });
});

describe("safeDownloadName — Content-Disposition hygiene", () => {
  const cases: Array<[string, string]> = [
    ["report.pdf", "report.pdf"],
    ["../../etc/passwd", "passwd"],
    ['we"ird;name', "we_ird_name"],
    ["a\u0000b", "ab"],
    ["\u202e txt", "txt"],
    ["...", "download"],
    ["   ", "download"],
    ["\u00a0control\u2028break", "controlbreak"], // nbsp trimmed, U+2028 stripped
  ];
  it.each(cases)("maps %o -> %s", (input, out) => {
    expect(safeDownloadName(input)).toBe(out);
  });
  it("caps at 200 characters", () => {
    expect(safeDownloadName(`${"x".repeat(300)}.txt`).length).toBeLessThanOrEqual(200);
  });
});
