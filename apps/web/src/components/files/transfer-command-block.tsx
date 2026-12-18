import { useState } from "react";
import { Check, Copy, ChevronDown, Terminal } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { useT } from "@/i18n/LangProvider";
import type { TransferCommand } from "@/lib/files-api";

/**
 * fm-transfer — one generated command, copy-first.
 *
 *  - `display` (the safe, placeheld shell text) is the copyable payload;
 *  - the argv view is opt-IN: some operators verify tokenisation before
 *    pasting, most never look — one toggle, never two code blocks;
 *  - a dry-run row badges itself DRY RUN and says so in the copy title:
 *    run-order is the API's job (twins are flattened before their executable
 *    twin), the badge is the human-visible half of that contract;
 *  - the per-command caveats collapse to one line each — the generator emits
 *    long safety prose and the dialog must not shout all of it at once.
 */
export function CommandBlock({ cmd }: { cmd: TransferCommand }) {
  const t = useT();
  const [copied, setCopied] = useState(false);
  const [showArgv, setShowArgv] = useState(false);
  const [showCaveats, setShowCaveats] = useState(false);
  const dry = cmd.variant === "dry-run";

  async function copy() {
    try {
      await navigator.clipboard.writeText(cmd.command);
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {
      /* clipboard refused (non-secure origin): the <pre> is selectable, that is the fallback */
    }
  }

  return (
    <div className="rounded-lg border border-white/10 bg-black/20">
      <div className="flex flex-wrap items-center gap-2 border-b border-white/10 px-3 py-1.5 text-xs">
        <Terminal className="h-3.5 w-3.5 text-muted-foreground" />
        <span className="font-semibold">{cmd.tool}</span>
        {dry && (
          <Badge variant="outline" className="text-[10px] text-sky-300 border-sky-400/40" title={t("files.transfer_dryrun_first")}>
            DRY RUN
          </Badge>
        )}
        {/* "" relPath = the root itself (a legit plan); long tails elide, full text in the title */}
        <Badge variant="outline" className="text-[10px]" title={cmd.relPath}>
          {cmd.relPath === "" ? "—" /* the root itself: no path segment to name */ : cmd.relPath.length > 28 ? `…${cmd.relPath.slice(-28)}` : cmd.relPath}
        </Badge>
        <span className="flex-1" />
        <button type="button" className="text-muted-foreground hover:text-foreground" onClick={() => setShowArgv((v) => !v)} title={t("files.transfer_view_argv")}>
          argv
        </button>
        <Button size="sm" variant="outline" className="h-6 gap-1 px-2 text-[11px]" onClick={() => void copy()} title={t("files.transfer_copy")}>
          {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          {copied ? t("files.transfer_copied") : t("files.transfer_copy")}
        </Button>
      </div>
      <pre dir="ltr" className="overflow-x-auto whitespace-pre-wrap break-all px-3 py-2 font-mono text-[11px] leading-relaxed">
        {showArgv ? cmd.argv.join("\u0000").replaceAll("\u0000", "\n") : cmd.display}
      </pre>
      <div className="px-3 pb-2 text-[11px] text-muted-foreground">
        <div>
          {t("files.transfer_where")}: {cmd.whereToRun}
        </div>
        {cmd.destinationPreview && (
          <div dir="ltr" className="truncate" title={cmd.destinationPreview}>
            {t("files.transfer_destination")}: {cmd.destinationPreview}
          </div>
        )}
        {cmd.caveats.length > 0 && (
          <>
            <button type="button" className="mt-1 inline-flex items-center gap-1 hover:text-foreground" onClick={() => setShowCaveats((v) => !v)}>
              <ChevronDown className={`h-3 w-3 transition-transform ${showCaveats ? "" : "-rotate-90"}`} />
              {t("files.transfer_caveats")} ({cmd.caveats.length})
            </button>
            {showCaveats && (
              <ul className="mt-1 list-disc space-y-1 pl-4">
                {cmd.caveats.map((c, i) => (
                  <li key={i}>{c}</li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </div>
  );
}
