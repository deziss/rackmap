import { useEffect, useMemo, useRef, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { toast } from "sonner";
import { AlertTriangle, Check, Copy, Download, RefreshCw, Upload } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { useT } from "@/i18n/LangProvider";
import { ApiError } from "@/lib/api";
import { fetchServers, serverKeys, useTransferCommands } from "@/lib/queries";
import { browseArchiveUrl, browseDownloadUrl, mintTransferToken, opsUpload, type TransferPlan, type TransferPeerRequest, type TransferRequestBody, type TransferTokenResponse } from "@/lib/files-api";
import type { FileRootDto } from "@/lib/files-api";
import { CommandBlock } from "./transfer-command-block";
import { defaultPeerKind, defaultTab, deleteBand, groupByTool, placeholderRows, preambleBlock, requiresCallout, tokenCountdown, visibleTabs, type TransferTab } from "./transfer-dialog-core";

/**
 * fm-transfer — the transfer dialog.
 *
 * Three tabs over ONE request shape (the same TransferRequestBody the API
 * documents): Download (HTTP bytes + mint-a-short-token curl), Upload (pick a
 * file for the write endpoint + push commands), Copy commands (the generated
 * rsync/scp/tar/rclone/aws set with preamble, placeholders, requires[] and the
 * --delete warning band).
 *
 * Nothing here composes a command: the plan is rendered as it arrives. The
 * API hands commands in RUN ORDER (dry-run twins immediately before their
 * executable twin); every list below keeps that order and badges the twins, so
 * a top-to-bottom read of this dialog is a correct runbook.
 *
 * Security posture the UI must keep honest (docs/files.md "Moving files…"):
 *  - the peer is addressed by SERVER ROW (picker) or by a literal absolute path
 *    the operator will run the command on — never host/user/port/bucket fields;
 *  - placeholders are rendered as a table with where-to-get, never filled in;
 *  - the minted token appears exactly once, gets a countdown, and the revoke
 *    hint names Profile → API tokens (the same seam DELETE /api-keys/:id uses).
 */
export interface TransferDialogProps {
  open: boolean;
  onOpenChange: (v: boolean) => void;
  root: FileRootDto;
  /** Selected root-relative paths (selection model or single row). May be empty = whole root. */
  paths: string[];
  canDownload: boolean;
  canWrite: boolean;
  /** Optional server-page entry: preselect an ssh peer for THIS server. */
  defaultPeer?: { kind: "ssh"; serverId: number };
  /** Filter chips already applied in the file view (fm-search owns the UI; we forward + display). */
  filterSpec?: unknown;
  filterLabel?: string;
  /** Called after a successful HTTP upload so the browser can refresh. */
  onUploaded?: () => void;
}

const PEER_PATH_Z_HINT = "/srv/backups/from-rackmap";

export function TransferDialog(props: TransferDialogProps) {
  const t = useT();
  const ident = props.root.slug;
  const tabs = visibleTabs({ rootKind: props.root.kind, canDownload: props.canDownload, canWrite: props.canWrite });
  const [tab, setTab] = useState<TransferTab>(() => defaultTab(tabs));
  useEffect(() => {
    if (props.open) setTab(defaultTab(tabs));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.open]);

  const paths = useMemo(() => props.paths.slice(0, 200), [props.paths]);
  const tooMany = props.paths.length > 200;

  const commands = useTransferCommands();
  const [plan, setPlan] = useState<TransferPlan | null>(null);

  // ── peer picker ───────────────────────────────────────────────────────────
  const [peerKind, setPeerKind] = useState<"ssh" | "local" | "s3">(() => props.defaultPeer?.kind ?? defaultPeerKind(props.root.kind));
  const [peerServerId, setPeerServerId] = useState<string>(props.defaultPeer ? String(props.defaultPeer.serverId) : "");
  const [peerPath, setPeerPath] = useState("");
  const [peerPrefix, setPeerPrefix] = useState("");

  // ── switches ──────────────────────────────────────────────────────────────
  const [tool, setTool] = useState<string>("auto");
  const [sourceDir, setSourceDir] = useState(false);
  const [deleteExtra, setDeleteExtra] = useState(false);
  const [checksum, setChecksum] = useState(false);
  const [compress, setCompress] = useState(true);
  const [dryRunOnly, setDryRunOnly] = useState(false);

  // Reset per-open plan when the request shape changes materially (paths/peer).
  useEffect(() => {
    setPlan(null);
  }, [ident, paths.join("\n"), peerKind, peerServerId, peerPath, peerPrefix]);

  function peer(): TransferPeerRequest | null {
    if (peerKind === "ssh") {
      const id = Number(peerServerId);
      if (!Number.isInteger(id) || id <= 0 || !peerPath.trim()) return null;
      return { kind: "ssh", serverId: id, path: peerPath.trim() };
    }
    if (peerKind === "local") {
      if (!peerPath.trim()) return null;
      return { kind: "local", path: peerPath.trim() };
    }
    return { kind: "s3", prefix: peerPrefix.trim() || undefined };
  }
  const peerReady = peer() !== null;

  function buildBody(direction: "download" | "upload"): TransferRequestBody | null {
    const p = peer();
    if (!p) return null;
    return {
      direction,
      ...(paths.length === 1 ? { path: paths[0] } : { paths: paths.length ? paths : [""] }),
      peer: p,
      ...(tool !== "auto" ? { tool: tool as TransferRequestBody["tool"] } : {}),
      sourceMode: sourceDir ? "directory" : "contents",
      ...(deleteExtra ? { deleteExtra: true } : {}),
      checksum,
      compressWire: compress,
      dryRun: dryRunOnly,
      // Filters travel verbatim to parseFilterSpec() when the view applied any:
      ...(props.filterSpec !== undefined ? { filters: props.filterSpec } : {}),
    };
  }

  function generate() {
    const body = buildBody(tab === "upload" ? "upload" : "download");
    if (!body) {
      toast.error(t("files.transfer_peer_path"));
      return;
    }
    commands.mutate(
      { ident, body },
      {
        onSuccess: (p) => setPlan(p),
        onError: (e) => toast.error(e instanceof Error ? e.message : String(e)),
      },
    );
  }

  return (
    <Dialog open={props.open} onOpenChange={props.onOpenChange}>
      <DialogContent className="max-w-3xl">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <RefreshCw className="h-4 w-4 text-primary" /> {t("files.transfer_title")} — {props.root.name}
          </DialogTitle>
          <DialogDescription>
            {paths.length === 0 ? t("files.transfer_root_selected") : t("files.transfer_paths_n", { vars: { count: paths.length } })}
            {props.filterLabel ? ` · ${props.filterLabel}` : ""}
          </DialogDescription>
        </DialogHeader>

        {tooMany && (
          <div className="rounded-md border border-amber-400/40 bg-amber-400/10 px-3 py-2 text-xs text-amber-200">{t("files.transfer_too_many_paths")}</div>
        )}

        <Tabs value={tab} onValueChange={(v) => setTab(v as TransferTab)}>
          <TabsList>
            {tabs.includes("download") && <TabsTrigger value="download">{t("files.transfer_tab_download")}</TabsTrigger>}
            {tabs.includes("upload") && <TabsTrigger value="upload">{t("files.transfer_tab_upload")}</TabsTrigger>}
            <TabsTrigger value="commands">{t("files.transfer_tab_commands")}</TabsTrigger>
          </TabsList>

          {tabs.includes("download") && (
            <TabsContent value="download" className="space-y-2">
              <DirectDownload {...props} paths={paths} />
              <MintPullToken {...props} />
            </TabsContent>
          )}

          {tabs.includes("upload") && (
            <TabsContent value="upload" className="space-y-3">
              <UploadPanel {...props} paths={paths} onUploaded={props.onUploaded} />
              <PeerPicker
                root={props.root}
                peerKind={peerKind}
                setPeerKind={setPeerKind}
                peerServerId={peerServerId}
                setPeerServerId={setPeerServerId}
                peerPath={peerPath}
                setPeerPath={setPeerPath}
                peerPrefix={peerPrefix}
                setPeerPrefix={setPeerPrefix}
              />
            </TabsContent>
          )}

          <TabsContent value="commands" className="space-y-3">
            <PeerPicker
              root={props.root}
              peerKind={peerKind}
              setPeerKind={setPeerKind}
              peerServerId={peerServerId}
              setPeerServerId={setPeerServerId}
              peerPath={peerPath}
              setPeerPath={setPeerPath}
              peerPrefix={peerPrefix}
              setPeerPrefix={setPeerPrefix}
            />
            <div className="flex flex-wrap items-center gap-x-4 gap-y-2 text-xs">
              <label className="flex items-center gap-1.5">
                <select value={tool} onChange={(e) => setTool(e.target.value)} className="rounded border border-white/10 bg-transparent px-1 py-0.5">
                  <option value="auto">{t("files.transfer_tool_auto")}</option>
                  {["rsync", "scp", "tar-ssh", "rclone", "aws-s3"].map((x) => (
                    <option key={x} value={x}>{x}</option>
                  ))}
                </select>
              </label>
              <label className="flex items-center gap-1.5" title={t("files.transfer_source_directory")}>
                <Switch checked={sourceDir} onCheckedChange={setSourceDir} />
                {t("files.transfer_switch_source_dir")}
              </label>
              <label className="flex items-center gap-1.5">
                <Switch checked={checksum} onCheckedChange={setChecksum} />
                checksum
              </label>
              <label className="flex items-center gap-1.5">
                <Switch checked={compress} onCheckedChange={setCompress} />
                compress
              </label>
              <label className="flex items-center gap-1.5 text-amber-200" title={t("files.transfer_delete_warning")}>
                <Switch checked={deleteExtra} onCheckedChange={setDeleteExtra} />
                {t("files.transfer_switch_delete")}
              </label>
              <label className="flex items-center gap-1.5">
                <Switch checked={dryRunOnly} onCheckedChange={setDryRunOnly} />
                {t("files.transfer_dryrun_first")}
              </label>
            </div>
            {props.filterSpec !== undefined && (
              <div className="rounded-md border border-white/10 bg-white/5 px-3 py-1.5 text-[11px] text-muted-foreground">{t("files.transfer_filters_note")}: {props.filterLabel ?? "—"}</div>
            )}
            <Button size="sm" onClick={generate} disabled={commands.isPending || !peerReady}>
              {commands.isPending ? t("files.transfer_generating") : t("files.transfer_generate")}
            </Button>
            {!peerReady && <div className="text-xs text-muted-foreground">{t("files.transfer_peer_path")}</div>}

            {plan && <PlanView plan={plan} />}
          </TabsContent>
        </Tabs>

        <DialogFooter className="text-[11px] text-muted-foreground">
          {t("files.transfer_host_note")}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/* ── resolved "legs" + plan rendering ─────────────────────────────────────── */

function PlanView({ plan }: { plan: TransferPlan }) {
  const t = useT();
  const band = deleteBand(plan);
  const req = requiresCallout(plan);
  const groups = groupByTool(plan.commands);
  const preamble = preambleBlock(plan);
  const [copiedPre, setCopiedPre] = useState(false);

  async function copyPreamble() {
    if (!preamble) return;
    await navigator.clipboard.writeText(preamble).catch(() => {});
    setCopiedPre(true);
    setTimeout(() => setCopiedPre(false), 2000);
  }

  return (
    <div className="space-y-3">
      <div className="grid gap-1 text-[11px] text-muted-foreground sm:grid-cols-2">
        <div dir="ltr" className="truncate rounded bg-white/5 px-2 py-1" title={`${plan.resolved.root.label}: ${plan.resolved.root.path}`}>
          {t("files.transfer_resolved")}: {plan.resolved.root.label} → <span className="font-mono">{plan.resolved.root.path}</span>
        </div>
        <div dir="ltr" className="truncate rounded bg-white/5 px-2 py-1" title={`${plan.resolved.peer.label}: ${plan.resolved.peer.path}`}>
          → {plan.resolved.peer.label} <span className="font-mono">{plan.resolved.peer.path}</span>
        </div>
      </div>

      {band?.shown && (
        <div className="flex items-start gap-2 rounded-md border border-destructive/40 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {t("files.transfer_delete_warning")}
            {band.maxDelete != null && <> {t("files.transfer_max_delete", { vars: { max: band.maxDelete } })}</>}{" "}
            <strong>{t("files.transfer_dryrun_first")}</strong>
          </span>
        </div>
      )}

      {req.needs.length > 0 && (
        <div className="rounded-md border border-white/10 bg-white/5 px-3 py-2 text-xs">
          <span className="text-muted-foreground">{t("files.transfer_requires")}: </span>
          {req.needs.map((r) => (
            <Badge key={r} variant="outline" className="mx-0.5 text-[10px]">
              {r}
            </Badge>
          ))}
          {req.missingText && <div className="mt-1 text-amber-200">{t("files.transfer_rackmap_missing", { vars: { tools: req.missingText } })}</div>}
        </div>
      )}

      {preamble && (
        <div className="rounded-lg border border-white/10 bg-black/20">
          <div className="flex items-center gap-2 border-b border-white/10 px-3 py-1.5 text-xs">
            <span className="font-semibold">export</span>
            <span className="flex-1" />
            <Button size="sm" variant="outline" className="h-6 gap-1 px-2 text-[11px]" onClick={() => void copyPreamble()}>
              {copiedPre ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
              {t("files.transfer_copy_preamble")}
            </Button>
          </div>
          <pre dir="ltr" className="overflow-x-auto px-3 py-2 font-mono text-[11px]">{preamble}</pre>
        </div>
      )}

      {groups.map((g) => (
        <div key={g.tool} className="space-y-1">
          {g.commands.map((c, i) => (
            <CommandBlock key={`${g.tool}:${c.relPath}:${i}`} cmd={c} />
          ))}
        </div>
      ))}

      {plan.refusals.length > 0 && (
        <details className="rounded-md border border-white/10 bg-white/5 px-3 py-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">{t("files.transfer_refusals")} ({plan.refusals.length})</summary>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {plan.refusals.map((r, i) => (
              <li key={i}>
                <span className="font-mono">{r.tool}</span>
                {r.relPath ? ` (${r.relPath})` : ""}: {r.refusal}
              </li>
            ))}
          </ul>
        </details>
      )}

      {plan.caveats.length > 0 && (
        <details className="rounded-md border border-white/10 bg-white/5 px-3 py-2 text-xs text-muted-foreground">
          <summary className="cursor-pointer">{t("files.transfer_caveats")} ({plan.caveats.length})</summary>
          <ul className="mt-1 list-disc space-y-1 pl-4">
            {plan.caveats.map((c, i) => (
              <li key={i}>{c}</li>
            ))}
          </ul>
        </details>
      )}

      {placeholderRows(plan).length > 0 && (
        <div className="rounded-md border border-primary/30 bg-primary/5 px-3 py-2 text-xs">
          <div className="mb-1 font-semibold">{t("files.transfer_placeholders_why")}</div>
          <ul className="space-y-1">
            {placeholderRows(plan).map((p) => (
              <li key={p.token}>
                <code className="font-mono text-primary">{p.token}</code> — {p.why}.{" "}
                <span className="text-muted-foreground">{p.howToGet}.</span>
              </li>
            ))}
          </ul>
        </div>
      )}

      <div className="text-[11px] text-muted-foreground">{t("files.transfer_host_note")}</div>
    </div>
  );
}

/* ── peer picker (row-addressed, never endpoint-shaped) ───────────────────── */

function PeerPicker(props: {
  root: FileRootDto;
  peerKind: "ssh" | "local" | "s3";
  setPeerKind: (v: "ssh" | "local" | "s3") => void;
  peerServerId: string;
  setPeerServerId: (v: string) => void;
  peerPath: string;
  setPeerPath: (v: string) => void;
  peerPrefix: string;
  setPeerPrefix: (v: string) => void;
}) {
  const t = useT();
  // Only used when the peer is "another server": a small list, cached like the
  // rest of the app; the picker never fetches without the dialog being open.
  const { data: serverPage } = useQuery({ queryKey: [...serverKeys.all, "transfer-peers"], queryFn: () => fetchServers({ limit: 1000 }), staleTime: 60_000 });
  const servers = serverPage?.items;
  return (
    <div className="space-y-2 rounded-md border border-white/10 bg-white/5 p-3">
      <div className="flex flex-wrap items-center gap-2 text-xs">
        <Label className="text-muted-foreground">{t("files.transfer_peer")}</Label>
        <Select value={props.peerKind} onValueChange={(v) => props.setPeerKind(v as "ssh" | "local" | "s3")}>
          <SelectTrigger className="h-7 w-36 text-xs"><SelectValue /></SelectTrigger>
          <SelectContent>
            <SelectItem value="ssh">{t("files.transfer_peer_ssh")}</SelectItem>
            <SelectItem value="local">{t("files.transfer_peer_local")}</SelectItem>
            {props.root.kind !== "s3" && <SelectItem value="s3">{t("files.transfer_peer_s3")}</SelectItem>}
          </SelectContent>
        </Select>
      </div>
      {props.peerKind === "ssh" && (
        <div className="grid gap-2 sm:grid-cols-2">
          <div>
            <Label className="text-xs text-muted-foreground">{t("files.transfer_peer_server")}</Label>
            <Select value={props.peerServerId} onValueChange={props.setPeerServerId}>
              <SelectTrigger className="h-8 text-xs"><SelectValue placeholder="—" /></SelectTrigger>
              <SelectContent>
                {(servers ?? []).filter((s) => s.id !== props.root.serverId).map((s) => (
                  <SelectItem key={s.id} value={String(s.id)}>{s.hostname} ({s.ip})</SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
          <div>
            <Label className="text-xs text-muted-foreground">{t("files.transfer_peer_path")}</Label>
            <Input dir="ltr" className="h-8 font-mono text-xs" placeholder={PEER_PATH_Z_HINT} value={props.peerPath} onChange={(e) => props.setPeerPath(e.target.value)} />
          </div>
        </div>
      )}
      {props.peerKind === "local" && (
        <div>
          <Label className="text-xs text-muted-foreground">{t("files.transfer_peer_path")}</Label>
          <Input dir="ltr" className="h-8 font-mono text-xs" placeholder="/home/you/incoming" value={props.peerPath} onChange={(e) => props.setPeerPath(e.target.value)} />
        </div>
      )}
      {props.peerKind === "s3" && (
        <div>
          <Label className="text-xs text-muted-foreground">{t("files.transfer_peer_prefix")}</Label>
          <Input dir="ltr" className="h-8 font-mono text-xs" placeholder="incoming/from-rackmap" value={props.peerPrefix} onChange={(e) => props.setPeerPrefix(e.target.value)} />
        </div>
      )}
    </div>
  );
}

/* ── Download tab: direct HTTP bytes + archive + token curl ───────────────── */

function DirectDownload({ root, paths, open }: TransferDialogProps & { paths: string[] }) {
  const t = useT();
  void open;
  const one = paths.length === 1 ? paths[0] : null;
  const dirCtx = one && !one.includes(".") ? one : paths.length === 0 ? "" : null;
  return (
    <div className="space-y-1.5 rounded-md border border-white/10 bg-white/5 p-3 text-xs">
      <div className="font-semibold">{t("files.transfer_direct")}</div>
      {paths.length === 0 && (
        <p className="text-muted-foreground">{t("files.transfer_root_selected")}</p>
      )}
      {paths.map((p) => (
        <a key={p} className="flex items-center gap-1.5 font-mono text-primary hover:underline" href={browseDownloadUrl(root.slug, p)} download>
          <Download className="h-3.5 w-3.5" /> {p || root.name}
        </a>
      ))}
      {dirCtx !== null && (root.kind === "local" || root.kind === "ssh") && (
        <a className="flex items-center gap-1.5 text-primary hover:underline" href={browseArchiveUrl(root.slug, dirCtx)}>
          <Download className="h-3.5 w-3.5" /> {t("files.download_as_archive")}
        </a>
      )}
      {dirCtx !== null && root.kind === "s3" && <p className="text-muted-foreground">{t("files.download_as_archive_s3")}</p>}
      {paths.length > 1 && <p className="text-muted-foreground">{t("files.transfer_direct_multi")}</p>}
    </div>
  );
}

function MintPullToken({ root }: TransferDialogProps) {
  const t = useT();
  const mint = useMutation({ mutationFn: (ident: string) => mintTransferToken(ident) });
  const [tok, setTok] = useState<TransferTokenResponse | null>(null);
  const [left, setLeft] = useState(0);
  const [copiedTok, setCopiedTok] = useState(false);
  const [copiedCurl, setCopiedCurl] = useState(false);
  const timer = useRef<ReturnType<typeof setInterval> | null>(null);

  useEffect(() => {
    if (!tok) return;
    const end = new Date(tok.expiresAt).getTime();
    const tick = () => setLeft(end - Date.now());
    tick();
    timer.current = setInterval(tick, 1000);
    return () => {
      if (timer.current) clearInterval(timer.current);
    };
  }, [tok]);

  // The curl carries the ${RACKMAP_TOKEN} PLACEHOLDER — same text the plan's
  // httpPull block uses — while the raw token gets its own one-time copy chip.
  // A pasted-into-shell token value would live in shell history for the rest of
  // the day even though the token itself dies in 15 minutes.
  const curl = `curl -fL --fail-with-body --retry 3 --retry-all-errors \\\n  -H "Authorization: Bearer \${RACKMAP_TOKEN}" \\\n  -o "$(basename <PATH>)" \\\n  "${typeof location !== "undefined" ? location.origin : ""}/api/v1/files/r/${"${root.slug}"}/download?path=<PATH>"`;

  return (
    <div className="space-y-2 rounded-md border border-white/10 bg-white/5 p-3 text-xs">
      <div className="font-semibold">{t("files.transfer_curl_title")}</div>
      {!tok && (
        <>
          <p className="text-muted-foreground">{t("files.transfer_token_shown_once")}</p>
          <Button size="sm" variant="outline" disabled={mint.isPending} onClick={() => mint.mutate(root.slug, { onSuccess: setTok, onError: (e) => toast.error(e instanceof Error ? e.message : String(e)) })}>
            {mint.isPending ? t("files.transfer_token_minting") : t("files.transfer_token_mint")}
          </Button>
        </>
      )}
      {tok && (
        <>
          <div className="flex items-center gap-2">
            <Badge variant="outline" className="text-[10px]">{tok.scopeRole}</Badge>
            <span className={left <= 0 ? "text-destructive" : "text-emerald-300"}>
              {t("files.transfer_token_expires_in")} {tokenCountdown(left)}
            </span>
            <button
              type="button"
              className="ml-auto rounded border border-white/10 px-1.5 py-0.5 font-mono text-[10px] text-muted-foreground hover:text-foreground"
              onClick={() => void navigator.clipboard.writeText(tok.token).then(() => { setCopiedTok(true); setTimeout(() => setCopiedTok(false), 2000); }).catch(() => {})}
            >
              {copiedTok ? <Check className="inline h-3 w-3 text-emerald-400" /> : <Copy className="inline h-3 w-3" />} {tok.start}…
            </button>
          </div>
          <pre dir="ltr" className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-black/30 px-2 py-1.5 font-mono text-[11px]">{curl}</pre>
          <Button size="sm" variant="outline" className="h-6 gap-1 px-2 text-[11px]" onClick={() => void navigator.clipboard.writeText(curl).then(() => { setCopiedCurl(true); setTimeout(() => setCopiedCurl(false), 2000); }).catch(() => {})}>
            {copiedCurl ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />} {t("files.transfer_copy")}
          </Button>
          <p className="text-muted-foreground">{t("files.transfer_token_revoke_hint")}</p>
        </>
      )}
    </div>
  );
}

/* ── Upload tab: pick files → fm-ops write endpoint ───────────────────────── */

function UploadPanel({ root, paths, onUploaded }: TransferDialogProps & { paths: string[] }) {
  const t = useT();
  const [busy, setBusy] = useState<string | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);
  // Target directory: the browser lists dirs WITHOUT trailing markers, so only
  // a SINGLE selected path is trustworthy — if its last segment carries an
  // extension it reads as a file, and the upload lands NEXT TO it (its dir);
  // without one it reads as a directory and lands INSIDE it. Any multi- or
  // empty selection uploads to the root. Same heuristic the Download tab uses
  // (dirCtx), so the two tabs never disagree about what a selection means.
  const targetDir = (() => {
    if (paths.length !== 1) return "";
    const p = paths[0] ?? "";
    if (p === "") return "";
    const seg = p.slice(p.lastIndexOf("/") + 1);
    if (!seg.includes(".")) return p; // treat as directory
    const i = p.lastIndexOf("/");
    return i <= 0 ? "" : p.slice(0, i); // file → its parent
  })();

  async function doUpload(file: File) {
    setBusy(file.name);
    try {
      // ops's real contract: multipart dir=<target> + files[] in a single part list.
      const res = await opsUpload(root.slug, targetDir, [file]);
      const failed = res.results.filter((r) => !r.ok);
      if (failed.length > 0) throw new Error(failed[0]!.error?.message ?? "upload failed");
      toast.success(t("files.upload_done", { vars: { name: file.name } }));
      onUploaded?.();
    } catch (e) {
      toast.error(e instanceof ApiError ? e.message : String(e));
    } finally {
      setBusy(null);
      if (fileRef.current) fileRef.current.value = "";
    }
  }

  return (
    <div className="space-y-2 rounded-md border border-white/10 bg-white/5 p-3 text-xs">
      <div className="font-semibold">{t("files.upload_pick")}</div>
      <div className="text-muted-foreground">
        {t("files.upload_to_path")}: <code className="font-mono">{targetDir || `/${root.name}`}</code>
      </div>
      <input
        ref={fileRef}
        type="file"
        className="text-xs file:mr-2 file:rounded file:border-0 file:bg-primary/20 file:px-2 file:py-1 file:text-xs"
        onChange={(e) => {
          const f = e.target.files?.[0];
          if (f) void doUpload(f);
        }}
      />
      {busy && <div className="flex items-center gap-1 text-muted-foreground"><Upload className="h-3 w-3 animate-pulse" /> {t("files.upload_doing")} {busy}</div>}
      <p className="text-muted-foreground">{t("files.upload_size_note")}</p>
    </div>
  );
}

