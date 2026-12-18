/**
 * fm-view — mounts view tests.
 *
 * There is no live sshd in any CI we have, so this file covers the parts that
 * are pure policy (and therefore the parts that can actually be wrong):
 *  1. the parsers against canned `df -P -B1` / `lsblk -b -d` output — normal
 *     output, mountpoints containing spaces, >2^32 sizes, unknown (`-`)
 *     utilisation, `df:` error noise, total failure, junk rows;
 *  2. the `===DISK===/===BLK===` base64 framing — including a mountpoint that
 *     literally contains `===DISKEND===`, which is the attack the framing
 *     exists to stop;
 *  3. pseudofilesystem / kernel-prefix / container-tree filtering, the
 *     mountpoint-based df↔lsblk join, and devices staying metadata-only
 *     (`browsable: false`);
 *  4. one partial failure each way, and the total-failure hard error;
 *  5. the "the remote command uses the house shapes / is read-only" claim, and
 *     the tenant-scoped unknown-server error.
 * A positive cache assertion (TTL hit) would need a reachable host, so it is
 * not faked here: the cache is exercised through `clearMountsCache` + the
 * not-found path only, and docs/files.md states the 60 s / 5 s behaviour.
 */
import { describe, it, expect, beforeEach } from "vitest";
import {
  parseDfOutput,
  parseLsblkOutput,
  mergeMounts,
  isPseudoFilesystem,
  buildMountsResult,
  getServerMounts,
  ServerNotFoundError,
  clearMountsCache,
  MOUNTS_CMD,
} from "../services/server-mounts.service.js";

/** Encode exactly like the remote one-liner does: base64 per line, newline after. */
const frame = (marker: string, end: string, body: string): string =>
  `${marker}\n${body
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => Buffer.from(l, "utf8").toString("base64"))
    .join("\n")}\n${end}`;

const frameBoth = (dfBody: string, blkBody: string): string =>
  `${frame("===DISK===", "===DISKEND===", dfBody)}\n${frame("===BLK===", "===BLKENDE===", blkBody)}`;

/** `LC_ALL=C df -P -B1` output, verbatim shape. */
const DF_CLEAN = [
  "Filesystem     1B-blocks         Used    Available Use% Mounted on",
  "/dev/nvme0n1p2  982655787008 421121024000 511809761280  46% /",
  "/dev/sda1        4000787030016 1900367872000 1898840825856  50% /srv/data",
  "/dev/nvme0n1p1     535744512     614400    534900224   1% /boot/efi",
  "/dev/sdb1         20000000000  9000000000  11000000000  45% /mnt/My Data",
  "tmpfs              8221908992     3244032  8211564544   1% /run/user/1000",
  "overlay            982655787008 421121024000 511809761280  46% /var/lib/docker/overlay2/x/merged",
  "shm                  67108864           0    67108864   0% /var/lib/docker/containers/y/shm",
].join("\n");

/** `LC_ALL=C lsblk -b -d -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE` output. */
const LSBLK_CLEAN = [
  "NAME          SIZE       TYPE MOUNTPOINT   FSTYPE",
  "sda  4000787030016 disk /srv/data       xfs",
  "nvme0n1 960197124096 disk              ext4",
  "sdb  20000000000 disk /mnt/My Data  ext4",
  "sr0   1073741816  rom   /mnt/iso      iso9660",
].join("\n");

/* ── parsers ────────────────────────────────────────────────────────────── */

describe("parseDfOutput", () => {
  it("parses POSIX output with byte sizes (including > 2^32)", () => {
    const { entries, ok } = parseDfOutput(DF_CLEAN);
    expect(ok).toBe(true);
    const root = entries.find((e) => e.mountpoint === "/")!;
    expect(root.device).toBe("/dev/nvme0n1p2");
    expect(root.sizeBytes).toBe(982655787008);
    expect(root.usedBytes).toBe(421121024000);
    expect(root.availBytes).toBe(511809761280);
    expect(root.usePct).toBe(46);
    const data = entries.find((e) => e.mountpoint === "/srv/data")!;
    expect(data.sizeBytes).toBe(4000787030016);
  });

  it("re-joins a mountpoint that contains spaces", () => {
    const { entries } = parseDfOutput(
      "Filesystem 1B-blocks Used Available Use% Mounted on\n/dev/x 100 20 80  10% /mnt/My Data",
    );
    expect(entries).toHaveLength(1);
    expect(entries[0]!.mountpoint).toBe("/mnt/My Data");
    expect(entries[0]!.sizeBytes).toBe(100);
    expect(entries[0]!.usePct).toBe(10);
  });

  it("treats an unknown utilisation as null, never 0", () => {
    const { entries } = parseDfOutput(
      "Filesystem 1B-blocks Used Available Use% Mounted on\nzfs/pool/ds - - -   - /tank",
    );
    expect(entries[0]!.usePct).toBeNull();
    expect(entries[0]!.sizeBytes).toBeNull();
    expect(entries[0]!.mountpoint).toBe("/tank");
  });

  it("drops the header, blank lines and `df:` error noise; ok=false when nothing is left", () => {
    const { entries, ok } = parseDfOutput("df: no file systems processed");
    expect(entries).toHaveLength(0);
    expect(ok).toBe(false);
    const both = parseDfOutput(`${DF_CLEAN}\n\ndf: /nope: Permission denied\n`);
    expect(both.ok).toBe(true);
    expect(both.entries.some((e) => e.device.startsWith("df:"))).toBe(false);
  });

  it("refuses a truncated row rather than inventing numbers", () => {
    const { entries } = parseDfOutput("Filesystem 1B-blocks Used Available Use% Mounted on\n/dev/x 100 20");
    expect(entries).toHaveLength(0);
  });
});

describe("parseLsblkOutput", () => {
  it("parses NAME/SIZE/TYPE/MOUNTPOINT/FSTYPE rows into metadata-only devices", () => {
    const { entries, ok } = parseLsblkOutput(LSBLK_CLEAN);
    expect(ok).toBe(true);
    const sda = entries.find((e) => e.device === "/dev/sda")!;
    expect(sda.sizeBytes).toBe(4000787030016);
    expect(sda.deviceType).toBe("disk");
    expect(sda.fstype).toBe("xfs");
    expect(sda.mountpoint).toBe("/srv/data");
    expect(sda.browsable).toBe(false);
    const sr0 = entries.find((e) => e.device === "/dev/sr0")!;
    expect(sr0.deviceType).toBe("rom");
    expect(sr0.mountpoint).toBe("/mnt/iso");
    expect(sr0.fstype).toBe("iso9660");
    // every row is metadata by policy — nothing here is ever browsable
    expect(entries.every((e) => e.browsable === false)).toBe(true);
  });

  it("splits a known fstype from a mountpoint that contains spaces", () => {
    const { entries } = parseLsblkOutput("NAME SIZE TYPE MOUNTPOINT FSTYPE\nsdb 999 part /mnt/My Data ext4");
    expect(entries[0]!.mountpoint).toBe("/mnt/My Data");
    expect(entries[0]!.fstype).toBe("ext4");
  });

  it("handles an empty mountpoint with a trailing fstype", () => {
    const { entries } = parseLsblkOutput("NAME SIZE TYPE MOUNTPOINT FSTYPE\nsdc 999 part  xfs");
    expect(entries[0]!.mountpoint).toBeNull();
    expect(entries[0]!.fstype).toBe("xfs");
  });

  it("drops rows whose NAME is not a plain device token", () => {
    const { entries, ok } = parseLsblkOutput(
      "NAME SIZE TYPE MOUNTPOINT FSTYPE\n;rm -rf / 1 disk / xfs\nweird-name! 1 disk / xfs\nd 1 disk / xfs",
    );
    expect(ok).toBe(true);
    expect(entries.map((e) => e.device)).toEqual(["/dev/d"]);
  });

  it("ok=false on output that carries no device row (lsblk missing)", () => {
    const { entries, ok } = parseLsblkOutput("lsblk: command not found");
    expect(entries).toHaveLength(0);
    expect(ok).toBe(false);
  });
});

/* ── filtering policy ───────────────────────────────────────────────────── */

describe("isPseudoFilesystem", () => {
  it("filters kernel-interface filesystem types", () => {
    for (const fstype of ["tmpfs", "proc", "sysfs", "devtmpfs", "overlay", "squashfs", "cgroup2", "ramfs"]) {
      expect(isPseudoFilesystem(fstype, "/dev/sda1", "/srv")).toBe(true);
    }
  });

  it("filters mountpoints RackMap refuses to register a root under", () => {
    for (const prefix of ["/proc", "/sys", "/dev", "/run", "/boot", "/snap"]) {
      expect(isPseudoFilesystem("ext4", "/dev/sda1", prefix)).toBe(true);
      expect(isPseudoFilesystem("ext4", "/dev/sda1", `${prefix}/sub`)).toBe(true);
    }
  });

  it("filters container-managed trees and non-storage df sources", () => {
    expect(isPseudoFilesystem("", "overlay", "/var/lib/docker/overlay2/x/merged")).toBe(true);
    expect(isPseudoFilesystem("", "shm", "/var/lib/docker/containers/y/shm")).toBe(true);
    expect(isPseudoFilesystem("", "tmpfs", "/tmp")).toBe(true);
    // a df SOURCE with no path separator and no host: is not browsable storage
    expect(isPseudoFilesystem("", "none", "/mnt")).toBe(true);
    expect(isPseudoFilesystem("", "fuse.gvfsd-fuse", "/run/user/1000/gvfs")).toBe(true);
  });

  it("keeps real storage, including ordinary disks whose source lives in /dev", () => {
    expect(isPseudoFilesystem("ext4", "/dev/sda1", "/srv")).toBe(false);
    expect(isPseudoFilesystem("xfs", "/dev/nvme0n1p2", "/")).toBe(false);
    expect(isPseudoFilesystem("ext4", "/dev/mapper/vg-lv", "/var/lib/postgresql")).toBe(false);
    expect(isPseudoFilesystem("", "nas01:/volume1", "/mnt/nas")).toBe(false);
    expect(isPseudoFilesystem("", "zfs/pool/ds", "/tank")).toBe(false);
  });
});

/* ── df ↔ lsblk join ────────────────────────────────────────────────────── */

describe("mergeMounts", () => {
  it("joins on mountpoint so the partition row gains lsblk's fstype", () => {
    const df = parseDfOutput(DF_CLEAN);
    const lsblk = parseLsblkOutput(LSBLK_CLEAN);
    const { entries, devices } = mergeMounts(df, lsblk);
    const data = entries.find((e) => e.mountpoint === "/srv/data")!;
    expect(data.device).toBe("/dev/sda1");
    expect(data.fstype).toBe("xfs");
    expect(data.sizeBytes).toBe(4000787030016);
    const sp = entries.find((e) => e.mountpoint === "/mnt/My Data")!;
    expect(sp.fstype).toBe("ext4");
    // rows a mount claimed stay out of the device list; unclaimed ones stay in
    expect(devices.map((d) => d.device)).toEqual(["/dev/nvme0n1", "/dev/sr0"]);
    expect(devices.every((d) => d.browsable === false)).toBe(true);
  });

  it("drops pseudofilesystem rows from entries", () => {
    const { entries } = mergeMounts(parseDfOutput(DF_CLEAN), parseLsblkOutput(LSBLK_CLEAN));
    expect(entries.some((e) => (e.mountpoint ?? "").startsWith("/run"))).toBe(false);
    expect(entries.some((e) => (e.mountpoint ?? "").startsWith("/boot"))).toBe(false);
    expect(entries.some((e) => (e.mountpoint ?? "").startsWith("/var/lib/docker"))).toBe(false);
    expect(entries.map((e) => e.mountpoint)).toEqual(["/", "/mnt/My Data", "/srv/data"]);
  });
});

/* ── framing ────────────────────────────────────────────────────────────── */

describe("mounts framing", () => {
  it("a mountpoint literally containing ===DISKEND=== cannot break the framing", () => {
    const evil = [
      "Filesystem 1B-blocks Used Available Use% Mounted on",
      "/dev/weird 100 50 50  50% ===DISKEND===/tricky",
    ].join("\n");
    const r = buildMountsResult({ id: 1, hostname: "h" }, frameBoth(evil, LSBLK_CLEAN));
    expect(r.dfOk).toBe(true);
    expect(r.entries.some((e) => e.mountpoint === "===DISKEND===/tricky")).toBe(true);
    expect(r.transport).toBe("ok");
  });

  it("noise outside the frames is ignored", () => {
    const stdout =
      "locale: Cannot set LC_ALL to default\n" +
      frame("===DISK===", "===DISKEND===", DF_CLEAN) +
      "\nrandom junk that is not base64 ===\n" +
      frame("===BLK===", "===BLKENDE===", LSBLK_CLEAN);
    const r = buildMountsResult({ id: 1, hostname: "h" }, stdout);
    expect(r.transport).toBe("ok");
    expect(r.entries.some((e) => e.mountpoint === "/srv/data")).toBe(true);
    expect(r.entries.some((e) => e.mountpoint === "/run/user/1000")).toBe(false);
  });

  it("one side failing is a partial with an honest note, not a blank page", () => {
    const onlyBlk = buildMountsResult({ id: 1, hostname: "h" }, frameBoth("", LSBLK_CLEAN));
    expect(onlyBlk.transport).toBe("partial");
    expect(onlyBlk.dfOk).toBe(false);
    expect(onlyBlk.lsblkOk).toBe(true);
    expect(onlyBlk.note).toMatch(/df failed/i);
    expect(onlyBlk.entries).toHaveLength(0);
    expect(onlyBlk.devices.length).toBeGreaterThan(0);

    const onlyDf = buildMountsResult(
      { id: 1, hostname: "h" },
      frameBoth(DF_CLEAN, "lsblk: command not found"),
    );
    expect(onlyDf.transport).toBe("partial");
    expect(onlyDf.lsblkOk).toBe(false);
    expect(onlyDf.note).toMatch(/lsblk/i);
    expect(onlyDf.entries.some((e) => e.mountpoint === "/srv/data")).toBe(true);
    // df alone has no type column → empty fstype, never a guess
    expect(onlyDf.entries.find((e) => e.mountpoint === "/")!.fstype).toBe("");
  });

  it("both halves failing is a hard error, never an empty 200", () => {
    expect(() => buildMountsResult({ id: 1, hostname: "h" }, "nothing useful")).toThrow(
      /df and lsblk both failed/,
    );
    expect(() => buildMountsResult({ id: 1, hostname: "h" }, "")).toThrow(/df and lsblk both failed/);
  });

  it("the remote command uses the house command shapes and is read-only", () => {
    expect(MOUNTS_CMD).toContain("LC_ALL=C df -P -B1");
    expect(MOUNTS_CMD).toContain("LC_ALL=C lsblk -b -d -o NAME,SIZE,TYPE,MOUNTPOINT,FSTYPE");
    expect(MOUNTS_CMD).toContain("===DISK===");
    expect(MOUNTS_CMD).toContain("===BLKENDE===");
    expect(MOUNTS_CMD).toContain("base64 -w0");
    // read-only: no write-capable shell meta and no mutating verbs
    expect(MOUNTS_CMD).not.toMatch(/\b(rm|mv|dd|mkfs|mount|umount|tee|truncate)\b/);
    expect(MOUNTS_CMD).not.toMatch(/[^2]>/);
  });
});

/* ── entry point (tenant scoping only; SSH itself needs a live host) ─────── */

describe("getServerMounts", () => {
  beforeEach(() => clearMountsCache());

  it("an unknown server id is ServerNotFoundError", async () => {
    await expect(getServerMounts(999999, 1)).rejects.toBeInstanceOf(ServerNotFoundError);
  });
});
