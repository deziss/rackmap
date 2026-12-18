import { describe, expect, it } from "vitest";
import {
  generateAwsCliCommand,
  generateRcloneCommand,
  generateRsyncCommand,
  generateScpCommand,
  generateTarSshCommand,
  type TransferCommandInput,
  type TransferEndpoint,
} from "../lib/file-transfer-cmd.js";

/**
 * GOLDEN COMMANDS.
 *
 * Every entry asserts the COMPLETE one-line `command` string of a canonical transfer, byte for
 * byte, plus `requires[]` and `whereToRun`. These are the strings an operator copies out of the
 * UI, so any flag change — reordered, added, dropped — breaks a test HERE rather than silently
 * changing what somebody runs with their key and their data. When you change a generator, you are
 * expected to read the diff of these strings and decide out loud whether it is right.
 *
 * Endpoints are deliberately realistic (port 2222, non-root paths, a bucket with a prefix) because
 * most quoting and operand-shape bugs hide in the combination, not in the parts.
 */

const SSH: TransferEndpoint = {
  kind: "ssh",
  host: "web01.dc1.example",
  user: "deploy",
  port: 2222,
  path: "/var/www/app",
};
const LOCAL = (path: string): TransferEndpoint => ({ kind: "local", path });
const S3: TransferEndpoint = { kind: "s3", bucket: "acme-backups", region: "eu-central-1", path: "app/prod" };

const RSH =
  '-e "ssh -p 2222 -i ${RACKMAP_SSH_KEY} -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o UserKnownHostsFile=${RACKMAP_KNOWN_HOSTS}"';
const SCP_OPTS =
  '-O -i "${RACKMAP_SSH_KEY}" -P 2222 -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${RACKMAP_KNOWN_HOSTS}"';
const REMOTE_SSH =
  'ssh -p 2222 -i "${RACKMAP_SSH_KEY}" -o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=yes -o "UserKnownHostsFile=${RACKMAP_KNOWN_HOSTS}" deploy@web01.dc1.example';
const SKIP_COMPRESS = "--skip-compress=gz/zip/tgz/tbz2/txz/zst/xz/mp4/mov/mkv/jpg/jpeg/png/gif/webp/webm/woff2/bz2";

interface Golden {
  label: string;
  input: TransferCommandInput;
  build: (input: TransferCommandInput) => ReturnType<typeof generateRsyncCommand>;
  command: string;
  requires: string[];
  whereToRun: "rackmap" | "remote" | "operator";
}

const GOLDENS: Golden[] = [
  {
    label: "rsync upload ssh -> local (the default: -rl, no -a, no ownership)",
    input: { direction: "upload", from: SSH, to: LOCAL("/backups/app") },
    build: generateRsyncCommand,
    command: `rsync ${RSH} -rl --partial-dir=.rsync-partial --info=progress2 deploy@web01.dc1.example:/var/www/app /backups/app`,
    requires: ["rsync", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "rsync download local -> ssh (operands flip, nothing else changes)",
    input: { direction: "download", from: LOCAL("/backups/app"), to: SSH },
    build: generateRsyncCommand,
    command: `rsync ${RSH} -rl --partial-dir=.rsync-partial --info=progress2 /backups/app deploy@web01.dc1.example:/var/www/app`,
    requires: ["rsync", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "rsync upload with wire compression (-z and --skip-compress together)",
    input: { direction: "upload", from: SSH, to: LOCAL("/backups/app"), compressWire: true },
    build: generateRsyncCommand,
    command: `rsync ${RSH} -rl --partial-dir=.rsync-partial -z ${SKIP_COMPRESS} --info=progress2 deploy@web01.dc1.example:/var/www/app /backups/app`,
    requires: ["rsync", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "rsync download preserving perms+times+owner, destination live-served",
    input: {
      direction: "download",
      from: LOCAL("/backups/app"),
      to: SSH,
      perms: true,
      times: true,
      owner: true,
      delayUpdates: true,
    },
    build: generateRsyncCommand,
    command: `rsync ${RSH} -rlptgo --partial-dir=.rsync-partial --delay-updates --info=progress2 /backups/app deploy@web01.dc1.example:/var/www/app`,
    requires: ["rsync", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "rsync upload, sourceMode 'directory' => the trailing slash IS emitted",
    // The trailing slash is the single most dangerous byte in rsync. It comes from the UI choice,
    // never from string-trimming, and `destinationPreview` states where the files land.
    input: {
      direction: "upload",
      from: { ...SSH, sourceMode: "directory" },
      to: LOCAL("/backups"),
    },
    build: generateRsyncCommand,
    command: `rsync ${RSH} -rl --partial-dir=.rsync-partial --info=progress2 deploy@web01.dc1.example:/var/www/app/ /backups`,
    requires: ["rsync", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "rsync upload, sourceMode 'contents' => NO trailing slash, the directory itself lands",
    input: {
      direction: "upload",
      from: { ...SSH, sourceMode: "contents" },
      to: LOCAL("/backups/app"),
    },
    build: generateRsyncCommand,
    command: `rsync ${RSH} -rl --partial-dir=.rsync-partial --info=progress2 deploy@web01.dc1.example:/var/www/app /backups/app`,
    requires: ["rsync", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "scp upload (scp is honest: -O for legacy servers, -P not -p, no filters)",
    input: { direction: "upload", from: SSH, to: LOCAL("/backups/app") },
    build: generateScpCommand,
    command: `scp ${SCP_OPTS} -r deploy@web01.dc1.example:/var/www/app /backups/app`,
    requires: ["scp", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "scp download with compression",
    input: { direction: "download", from: LOCAL("/backups/app"), to: SSH, compressWire: true },
    build: generateScpCommand,
    command: `scp ${SCP_OPTS} -r -C /backups/app deploy@web01.dc1.example:/var/www/app`,
    requires: ["scp", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "tar over ssh upload (one pipeline, bare |, the far half quoted ONCE)",
    input: {
      direction: "upload",
      from: LOCAL("/var/www/app"),
      to: SSH,
    },
    build: generateTarSshCommand,
    command: `tar -C /var/www/app --numeric-owner -cf - . | ${REMOTE_SSH} 'tar -C '\\''/var/www/app'\\'' -xf -'`,
    requires: ["tar", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "tar over ssh DOWNLOAD with gzip: ssh creates REMOTELY, local tar extracts (the pipe only goes left to right)",
    input: {
      direction: "download",
      from: { ...SSH },
      to: LOCAL("/backups/app"),
      compressWire: true,
    },
    build: generateTarSshCommand,
    command: `${REMOTE_SSH} 'tar -C '\\''/var/www/app'\\'' --numeric-owner -czf - .' | tar -C /backups/app -xzf -`,
    requires: ["tar", "ssh", "gzip"],
    whereToRun: "operator",
  },
  {
    label: "tar over ssh of ONE FILE: -C is the PARENT directory, member is the bare name",
    input: {
      direction: "upload",
      from: LOCAL("/etc/app.conf"),
      to: { ...SSH, path: "/backups" },
      sourceIsDirectory: false,
    },
    build: generateTarSshCommand,
    command: `tar -C /etc --numeric-owner -cf - app.conf | ${REMOTE_SSH} 'tar -C '\\''/backups'\\'' -xf -'`,
    requires: ["tar", "ssh"],
    whereToRun: "operator",
  },
  {
    label: "rclone copy up to S3 (credentials live in the named remote, never here)",
    input: { direction: "upload", from: LOCAL("/data/app"), to: S3 },
    build: generateRcloneCommand,
    command: 'rclone copy /data/app "${RACKMAP_RCLONE_REMOTE}:acme-backups/app/prod"',
    requires: ["rclone"],
    whereToRun: "operator",
  },
  {
    label: "rclone sync down (mirror): checksum + the engine's filter rules in order",
    input: {
      direction: "download",
      from: S3,
      to: LOCAL("/data/app"),
      deleteExtra: true,
      checksum: true,
      filters: { include: [{ ext: ["log"] }], exclude: [{ includeGlobs: ["tmp/"] }] },
    },
    build: generateRcloneCommand,
    command:
      'rclone sync --checksum \'--filter=-**/.*\' --filter=-tmp \'--filter=-tmp/**\' \'--filter=+**/*.log\' \'--filter=- *\' "${RACKMAP_RCLONE_REMOTE}:acme-backups/app/prod" /data/app',
    requires: ["rclone"],
    whereToRun: "operator",
  },
  {
    label: "aws s3 cp up (--recursive for a tree, --region explicit, no credentials)",
    input: { direction: "upload", from: LOCAL("/data/app"), to: S3 },
    build: generateAwsCliCommand,
    command: "aws s3 cp --recursive --region eu-central-1 /data/app s3://acme-backups/app/prod --only-show-errors --no-progress",
    requires: ["aws"],
    whereToRun: "operator",
  },
  {
    label: "aws s3 sync --delete down (pattern args REVERSED from rclone/rsync on purpose)",
    // aws evaluates --exclude/--include left to right with first-match-wins too, but its docs put
    // the broad `--exclude "*"` LAST for an include-list, which is the opposite of rsync's line;
    // the ordering here is the documented aws one, asserted so nobody "unifies" it wrongly.
    input: {
      direction: "download",
      from: S3,
      to: LOCAL("/data/app"),
      deleteExtra: true,
      filters: { include: [{ ext: ["log"] }], exclude: [] },
    },
    build: generateAwsCliCommand,
    command:
      "aws s3 sync --delete --region eu-central-1 --exclude '*' --include '*.log' --exclude '.*' --exclude '*/.*' s3://acme-backups/app/prod /data/app --only-show-errors --no-progress",
    requires: ["aws"],
    whereToRun: "operator",
  },
  {
    label: "aws s3 cp of ONE object: --recursive would copy a prefix, so it is absent",
    input: {
      direction: "download",
      from: { ...S3, path: "app/prod/app.env" },
      to: LOCAL("/etc/app.env"),
      sourceIsDirectory: false,
    },
    build: generateAwsCliCommand,
    command: "aws s3 cp --region eu-central-1 s3://acme-backups/app/prod/app.env /etc/app.env --only-show-errors --no-progress",
    requires: ["aws"],
    whereToRun: "operator",
  },
];

describe("golden commands (exact strings)", () => {
  for (const g of GOLDENS) {
    it(g.label, () => {
      const r = g.build(g.input);
      expect(r.ok, r.refusal ?? "").toBe(true);
      expect(r.command).toBe(g.command);
      expect(r.requires).toEqual(g.requires);
      expect(r.whereToRun).toBe(g.whereToRun);
      // Invariants every golden must hold, so a new tool added to this table inherits them.
      // The program must be the tool itself — except a tar PULL, which legitimately starts with
      // `ssh` because that is the creating end of the pipe.
      const program = r.argv[0];
      if (r.tool === "tar-ssh") expect(program === "tar" || program === "ssh").toBe(true);
      else expect(program).toBe(r.tool === "aws-s3" ? "aws" : r.tool);
      // No secret, ever: no private-key body, no long base64 blob (aws keys are 40 chars, and a
      // bearer token is usually longer). The lookbehind/allowlist matters — `--skip-compress=`
      // holds a long run of letters and slashes, which a naive `[A-Za-z0-9/+=]{40}` would flag.
      expect(r.command).not.toMatch(/-----BEGIN/);
      const blobs = r.command.match(/[A-Za-z0-9+/]+={2,}/g) ?? [];
      for (const b of blobs) expect(b.length, `suspicious base64-looking blob: ${b}`).toBeLessThan(30);
      expect(r.command).not.toMatch(/(AKIA|ASIA)[0-9A-Z]{16}/);
      expect(r.notes.join(" ")).toMatch(/RackMap/i);
      expect(r.preamble.length).toBeGreaterThan(0);
      // `display` is the copy-paste form; `command` is the same line. tar's `|` is the one argv
      // position renderShellText() cannot reproduce (it would quote the pipe), which is exactly why
      // the `display` field exists — so tar is compared here, and the pipe is asserted by value.
      expect(r.display.replace(/ \\\n/g, " ")).toBe(r.command);
      if (r.tool === "tar-ssh") expect(r.argv).toContain("|");
    });
  }

  it("the delete twin is the dry run, and it is the one shipped FIRST", () => {
    const r = generateRsyncCommand({
      direction: "upload",
      from: SSH,
      to: LOCAL("/backups/app"),
      deleteExtra: true,
      filters: { include: [{ ext: ["log"] }], exclude: [] },
    });
    expect(r.ok).toBe(true);
    expect(r.checkFirst?.ok).toBe(true);
    expect(r.checkFirst?.argv).toContain("-n");
    expect(r.argv).not.toContain("-n");
    // Both halves carry --delete and its cap: the cap is not a dry-run-only decoration.
    expect(r.checkFirst?.command).toContain("--delete --max-delete=200");
    expect(r.command).toContain("--delete --max-delete=200");
    // Engine-first ordering: negatives, the directory-traversal include, positives, catch-all.
    expect(r.command).toContain(
      `'--exclude=**/.*' '--include=*/' '--include=**/*.log' '--exclude=*'`,
    );
    // The twin differs from the real command ONLY by the single ` -n` inserted before the operands:
    // identical quoting, identical filter order, identical caps. Anything else would mean the dry
    // run checks a different transfer than the one that will run.
    const twin = r.checkFirst!.command;
    expect(twin.split(" -n ").length - 1).toBe(1);
    expect(twin.replace(" -n ", " ")).toBe(r.command);
  });

  it("list mode is two commands whose first half is the whole selection", () => {
    const r = generateRsyncCommand({
      direction: "upload",
      from: SSH,
      to: LOCAL("/backups/app"),
      filterStyle: "files-from",
      filters: { include: [{ ext: ["log"], olderThanMs: 36 * 3_600_000, maxBytes: 5_000_000 }], exclude: [] },
    });
    expect(r.ok, r.refusal ?? "").toBe(true);
    expect(r.stepsBefore.map((s) => s.command)).toEqual([
      'mkdir -p "${HOME}/.config/rackmap/transfer" && cd \'/var/www/app\' && find . ! \'(\' -path \'*/.*\' -o -name \'.*\' \')\' \'(\' \'(\' -name \'*.log\' -size -5000001c ! -newermt "@$(( $(date +%s) - 129600 ))" \')\' \')\' -type f -print0 | sort -z > "${HOME}/.config/rackmap/transfer/files.list"',
    ]);
    expect(r.command).toBe(
      `rsync ${RSH} -rl --partial-dir=.rsync-partial --info=progress2 -0 -s "--files-from=\${HOME}/.config/rackmap/transfer/files.list" -m deploy@web01.dc1.example:/var/www/app /backups/app`,
    );
    expect(r.requires).toEqual(["rsync", "ssh", "find", "sort", "date"]);
  });
});
