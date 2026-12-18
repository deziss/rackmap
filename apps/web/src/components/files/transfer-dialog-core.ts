/**
 * fm-transfer — the pure decisions behind the transfer dialog, extracted so
 * they are unit-testable in the node environment this repo's web tests run in
 * (no jsdom by design; same pattern as gallery-core.ts). transfer-dialog.tsx
 * imports ALL of this and adds only markup.
 *
 * The invariant functions here exist because the dialog renders SECURITY
 * information: run order (dry-run before execute), the delete warning, the
 * "RackMap cannot run this" callout and the placeholder table. If any of them
 * drifts, what an operator copies into a shell stops matching what RackMap's
 * audit row says it showed them.
 */
import type { TransferCommand, TransferPlan, TransferPeerRequest } from "@/lib/files-api";
import type { FileRootDto } from "@/lib/files-api";

export type TransferTab = "download" | "upload" | "commands";
export type PeerKind = TransferPeerRequest["kind"];

/** Which tabs make sense for a root + role. The API re-checks all of this;
 * hiding a tab only removes an affordance that would 400/403. */
export function visibleTabs(opts: { rootKind: FileRootDto["kind"]; canDownload: boolean; canWrite: boolean }): TransferTab[] {
  const tabs: TransferTab[] = ["commands"]; // commands only ever NAME paths; read access is enough
  if (opts.canDownload) tabs.unshift("download");
  // Upload tab: writable roots for writers; s3 has no HTTP upload route yet.
  if (opts.canWrite && opts.rootKind !== "s3") tabs.push("upload");
  return tabs;
}

/** Default tab when the dialog opens (Download wins when it exists). */
export function defaultTab(tabs: TransferTab[]): TransferTab {
  return tabs[0] === "download" ? "download" : tabs[0] ?? "commands";
}

/** Group commands the way the UI renders them while PRESERVING relative order —
 * rsync's dry-run twin must stay immediately before its executable twin, so a
 * "group by tool" that reordered would silently break RESEARCH §7. This one
 * cannot: it walks once and keys stably. */
export function groupByTool(commands: TransferCommand[]): { tool: string; commands: TransferCommand[] }[] {
  const order: string[] = [];
  const map = new Map<string, TransferCommand[]>();
  for (const c of commands) {
    if (!map.has(c.tool)) {
      map.set(c.tool, []);
      order.push(c.tool);
    }
    map.get(c.tool)!.push(c);
  }
  return order.map((tool) => ({ tool, commands: map.get(tool)! }));
}

/** Is this command a dry-run/shadow run? Variant first (the API's word), then
 * the argv switches, for hand-edited or future payloads. */
export function isDryRun(cmd: TransferCommand): boolean {
  if (cmd.variant === "dry-run") return true;
  // Careful with && inside ||-chains: bind the rclone special case in its own
  // includes() so it is position-independent (`copy -i src dst` has -i mid-argv).
  return cmd.argv.some((a) => a === "-n" || a === "--dry-run" || a === "--dryrun") || (cmd.tool === "rclone" && cmd.argv.includes("-i"));
}

/** Index of the first EXECUTABLE command that carries the given switch, and the
 * index of the dry-run twin that must be run before it. `null` when the plan
 * contains no such pair. The dialog renders the warning band from this. */
export function deleteBand(plan: TransferPlan): { shown: boolean; maxDelete: number | null; dryRunFirst: boolean } | null {
  if (!plan.deleteGuard?.requested) return null;
  return { shown: true, maxDelete: plan.deleteGuard.maxDelete, dryRunFirst: plan.deleteGuard.dryRunFirst };
}

/** The requires[] callout: tools needed WHERE YOU RUN, minus the ones RackMap's
 * own container lacks (that distinction is the whole honest-runtime story). */
export function requiresCallout(plan: TransferPlan): { needs: string[]; rackmapMissing: string[]; missingText: string | null } {
  const missingText =
    plan.containerMissingTools.length > 0
      ? plan.containerMissingTools.join(", ")
      : null;
  return { needs: plan.requires, rackmapMissing: plan.containerMissingTools, missingText };
}

/** The peer the dialog should preselect for a root kind. Mirrors the route's
 * legal pairs: s3 ↔ fs, ssh ↔ anything-except-itself, local ↔ ssh/s3. */
export function defaultPeerKind(rootKind: FileRootDto["kind"]): PeerKind {
  return rootKind === "s3" ? "local" : "ssh";
}

/** Every placeholder token the plan can print (command-level + curl's token) —
 * the dialog shows the deduped table with "where each one comes from". */
export function placeholderRows(plan: TransferPlan): { token: string; why: string; howToGet: string }[] {
  const seen = new Set(plan.placeholders.map((p) => p.token));
  const rows = [...plan.placeholders];
  // The HTTP pull block references the token placeholder without fm-cmdgen
  // emitting a row for it (RackMap's own route is not a generated command).
  if (plan.httpPull && !seen.has("${RACKMAP_TOKEN}")) {
    rows.push({
      token: "${RACKMAP_TOKEN}",
      why: "the pull URL below is authenticated with it — mint one in the Download tab (short-lived, viewer-scoped, revocable)",
      howToGet: "this dialog's Download tab, or RackMap → Profile → API tokens; revoke it when the transfer is done",
    });
  }
  return rows;
}

/** Cap the paths a request may carry (the API answers 400 over its own cap;
 * the dialog stops the user at the same number the plan reports). */
export function trimPaths(paths: string[], maxPaths: number): string[] {
  return paths.slice(0, maxPaths);
}

/** Copy the "set these first" export block as one shell snippet. */
export function preambleBlock(plan: TransferPlan, baseUrl?: string): string | null {
  const lines = [...plan.preamble];
  if (lines.length === 0) return null;
  void baseUrl; // reserved: a ${RACKMAP_BASE_URL} export already travels in preamble
  return lines.join("\n");
}

/** Countdown text for the token ("expires in 14:32"). Pure so the test can pin
 * the shape; the component drives the clock via setInterval. */
export function tokenCountdown(msLeft: number): string {
  if (msLeft <= 0) return "00:00";
  const total = Math.floor(msLeft / 1000);
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${String(m).padStart(2, "0")}:${String(s).padStart(2, "0")}`;
}

/** i18n keys the dialog resolves. The web test asserts each exists in ALL FOUR
 * locales (same pattern as files-view.test.ts's CATEGORY_LABEL_KEY check). */
export const TRANSFER_KEYS = [
  "files.transfer_title",
  "files.transfer_tab_download",
  "files.transfer_tab_upload",
  "files.transfer_tab_commands",
  "files.transfer_generate",
  "files.transfer_generating",
  "files.transfer_empty_paths",
  "files.transfer_peer_ssh",
  "files.transfer_peer_local",
  "files.transfer_peer_s3",
  "files.transfer_peer_server",
  "files.transfer_peer_path",
  "files.transfer_peer_prefix",
  "files.transfer_switch_source_dir",
  "files.transfer_switch_delete",
  "files.transfer_delete_warning",
  "files.transfer_dryrun_first",
  "files.transfer_requires",
  "files.transfer_rackmap_missing",
  "files.transfer_placeholders_why",
  "files.transfer_copy",
  "files.transfer_copied",
  "files.transfer_view_argv",
  "files.transfer_copy_preamble",
  "files.transfer_curl_title",
  "files.transfer_token_mint",
  "files.transfer_token_minting",
  "files.transfer_token_shown_once",
  "files.transfer_token_expires_in",
  "files.transfer_token_revoke_hint",
  "files.transfer_direct_link",
  "files.download_as_archive",
  "files.download_as_archive_s3",
  "files.upload_pick",
  "files.upload_to_path",
  "files.upload_doing",
  "files.upload_done",
  "files.upload_denied",
  "files.transfer_refusals",
  "files.transfer_caveats",
  "files.transfer_where",
  "files.transfer_source_contents",
  "files.transfer_source_directory",
  "files.transfer_destination",
  "files.transfer_resolved",
  "files.transfer_tool",
  "files.transfer_tool_auto",
  "files.transfer_filters_note",
  "files.transfer_too_many_paths",
] as const;
