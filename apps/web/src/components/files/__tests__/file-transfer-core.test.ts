/**
 * fm-transfer web unit tests — the PURE decisions behind the dialog (no DOM by
 * design, see vitest.config.ts). These functions render SECURITY information:
 * run order (dry-run twin before its executable twin), the --delete warning,
 * the "RackMap cannot run this" callout and the placeholder table. If one of
 * them drifts, the text an operator pastes into a shell stops matching what
 * RackMap's audit row says it showed them — hence pinned here, not just in the
 * API suite. Key parity across the four locales rides along (TRANSFER_KEYS).
 */
import { describe, it, expect } from "vitest";
import {
  visibleTabs,
  defaultTab,
  groupByTool,
  isDryRun,
  deleteBand,
  requiresCallout,
  defaultPeerKind,
  placeholderRows,
  trimPaths,
  preambleBlock,
  tokenCountdown,
  TRANSFER_KEYS,
} from "../transfer-dialog-core";
import { resources } from "../../../i18n/registry";
import type { TransferCommand, TransferPlan } from "@/lib/files-api";

const cmd = (over: Partial<TransferCommand> = {}): TransferCommand => ({
  tool: "rsync",
  command: "rsync -av ...",
  display: "rsync -av ...",
  argv: ["rsync", "-av", "a", "b"],
  whereToRun: "your machine",
  notes: [],
  caveats: [],
  placeholders: [],
  requires: ["rsync"],
  preamble: [],
  destinationPreview: "/tmp/b",
  ok: true,
  relPath: "a",
  variant: "execute",
  ...over,
});

const emptyPlan = (over: Partial<TransferPlan> = {}): TransferPlan => ({
  root: { id: 1, slug: "r", name: "R", kind: "ssh", readOnly: false },
  direction: "download",
  sourceMode: "contents",
  resolved: {
    root: { kind: "ssh", path: "/srv", label: "web1:/srv" },
    peer: { kind: "local", path: "/home/me", label: "/home/me" },
  },
  commands: [],
  refusals: [],
  requires: [],
  containerMissingTools: [],
  preamble: [],
  placeholders: [],
  caveats: [],
  destinationPreviews: [],
  deleteGuard: null,
  httpPull: null,
  token: null,
  limits: { maxPaths: 200, tokenTtlMinutes: 15, tokenMintCap: 10 },
  ...over,
});

describe("tab visibility", () => {
  it("commands is always available; download needs file.download", () => {
    expect(visibleTabs({ rootKind: "ssh", canDownload: false, canWrite: false })).toEqual(["commands"]);
    expect(visibleTabs({ rootKind: "ssh", canDownload: true, canWrite: false })).toEqual(["download", "commands"]);
  });
  it("upload tab exists for writers on writable fs roots only (no s3 upload route)", () => {
    expect(visibleTabs({ rootKind: "ssh", canDownload: false, canWrite: true })).toEqual(["commands", "upload"]);
    expect(visibleTabs({ rootKind: "s3", canDownload: false, canWrite: true })).toEqual(["commands"]);
  });
  it("default tab is download when it exists, otherwise the first one", () => {
    expect(defaultTab(["download", "commands"])).toBe("download");
    expect(defaultTab(["commands", "upload"])).toBe("commands");
    expect(defaultTab([])).toBe("commands");
  });
  it("peer default mirrors the legal pairs: s3 root ↔ local fs, fs root ↔ ssh", () => {
    expect(defaultPeerKind("s3")).toBe("local");
    expect(defaultPeerKind("ssh")).toBe("ssh");
    expect(defaultPeerKind("local")).toBe("ssh");
  });
});

describe("run order survives grouping (RESEARCH §7 dry-run-first)", () => {
  it("groupByTool keeps dry-run immediately before its executable twin", () => {
    const rsyncDry = cmd({ variant: "dry-run", argv: ["rsync", "-anv", "a", "b"] });
    const rsyncGo = cmd({ variant: "execute" });
    const scpGo = cmd({ tool: "scp", variant: "execute", argv: ["scp", "a", "b"] });
    const groups = groupByTool([rsyncDry, rsyncGo, scpGo]);
    expect(groups.map((g) => g.tool)).toEqual(["rsync", "scp"]);
    expect(groups[0].commands.map((c) => c.variant)).toEqual(["dry-run", "execute"]);
  });
  it("isDryRun flags variant and the tool-native dry flags", () => {
    expect(isDryRun(cmd({ variant: "dry-run" }))).toBe(true);
    expect(isDryRun(cmd({ argv: ["tar", "-n", "x"] }))).toBe(true);
    // position-independent: -i sits mid-argv in a real rclone dry-run
    expect(isDryRun(cmd({ tool: "rclone", argv: ["rclone", "copy", "-i", "a", "b"] }))).toBe(true);
    // -i means "ignore times" for tar, not dry: only rclone gets that exception
    expect(isDryRun(cmd({ tool: "tar-ssh", argv: ["tar", "-cf", "-", "-i", "a"] }))).toBe(false);
    // -n means "dry" for nothing but rclone here; an execute rclone copy stays execute
    expect(isDryRun(cmd({ tool: "rclone", argv: ["rclone", "copy", "a", "b"] }))).toBe(false);
    expect(isDryRun(cmd({ tool: "scp", argv: ["scp", "-p", "a", "b"] }))).toBe(false);
  });
});

describe("delete + requires callouts", () => {
  it("deleteBand only exists when deleteExtra was requested", () => {
    expect(deleteBand(emptyPlan())).toBeNull();
    const band = deleteBand(emptyPlan({ deleteGuard: { requested: true, maxDelete: 200, dryRunFirst: true } }));
    expect(band).toEqual({ shown: true, maxDelete: 200, dryRunFirst: true });
  });
  it("requiresCallout separates needs-on-your-machine from missing-in-RackMap", () => {
    const c = requiresCallout(emptyPlan({ requires: ["rsync"], containerMissingTools: ["rsync"] }));
    expect(c.needs).toEqual(["rsync"]);
    expect(c.missingText).toBe("rsync");
    expect(requiresCallout(emptyPlan({ requires: ["tar"] })).missingText).toBeNull();
  });
});

describe("placeholders", () => {
  it("${RACKMAP_TOKEN} row is added only alongside an httpPull block", () => {
    const noPull = placeholderRows(emptyPlan());
    expect(noPull.map((r) => r.token)).not.toContain("${RACKMAP_TOKEN}");
    const pull = emptyPlan({ httpPull: { url: "u", curl: "curl -H 'Authorization: Bearer ${RACKMAP_TOKEN}' u", expiresInSeconds: 900 } });
    const withPull = placeholderRows(pull);
    expect(withPull.map((r) => r.token)).toContain("${RACKMAP_TOKEN}");
    // deduped when the generator already emitted the row
    const twice = placeholderRows(emptyPlan({
      placeholders: [{ token: "${RACKMAP_TOKEN}", why: "w", howToGet: "h" }],
      httpPull: { url: "u", curl: "curl ${RACKMAP_TOKEN}", expiresInSeconds: 900 },
    }));
    expect(twice.filter((r) => r.token === "${RACKMAP_TOKEN}")).toHaveLength(1);
  });
});

describe("misc pure helpers", () => {
  it("trimPaths caps at the plan limit", () => {
    expect(trimPaths(["a", "b", "c"], 2)).toEqual(["a", "b"]);
  });
  it("preambleBlock is null without preamble and shell-joinable with it", () => {
    expect(preambleBlock(emptyPlan())).toBeNull();
    expect(preambleBlock(emptyPlan({ preamble: ["export A=1", "export B=2"] }))).toBe("export A=1\nexport B=2");
  });
  it("tokenCountdown is mm:ss, floored, and never goes negative", () => {
    expect(tokenCountdown(14 * 60_000 + 32_000)).toBe("14:32");
    expect(tokenCountdown(999)).toBe("00:00");
    expect(tokenCountdown(-5)).toBe("00:00");
  });
});

describe("transfer dialog i18n keys ship in all four locales", () => {
  it("TRANSFER_KEYS exist everywhere (en/de/fr/hi)", () => {
    for (const loc of ["en", "de", "fr", "hi"] as const) {
      for (const k of TRANSFER_KEYS) {
        expect(resources[loc], `${loc}:${k}`).toHaveProperty(k);
      }
    }
  });
  it("the mount-point keys added outside the dialog exist in all four locales", () => {
    for (const loc of ["en", "de", "fr", "hi"] as const) {
      for (const k of ["files.transfer_open", "files.transfer_get_command", "files.transfer_too_large_hint"]) {
        expect(resources[loc], `${loc}:${k}`).toHaveProperty(k);
      }
    }
  });
});
