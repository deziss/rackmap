import type { NetInfo } from "@inv/shared";

function fmtRate(n: number): string {
  if (!n || isNaN(n)) return "0 B";
  if (n < 1024) return `${n} B`;
  const units = ["KB", "MB", "GB", "TB", "PB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

function Track({ pct, color }: { pct: number; color: string }) {
  return (
    <div className="h-2 w-full overflow-hidden rounded bg-muted">
      <div
        className={`h-full rounded transition-all ${color}`}
        style={{ width: `${Math.min(100, Math.max(0, pct))}%` }}
      />
    </div>
  );
}

/** One interface, laid out like a filesystem row in Mounted Filesystems:
 * label + rates on top, green RX and blue TX bars underneath. A negotiated
 * link speed turns the bars into real utilisation; without one (veth, bond,
 * wifi) they are relative to the busiest interface, so the picture stays
 * comparable even when the denominator is unknown. */
function NetRow({ n, fallbackScaleBytes }: { n: NetInfo; fallbackScaleBytes: number }) {
  const linkBytesPerSec = n.speedMbps && n.speedMbps > 0 ? (n.speedMbps * 1e6) / 8 : null;
  const scale = linkBytesPerSec ?? fallbackScaleBytes;
  const rxPct = scale > 0 ? (n.rxBytesPerSec / scale) * 100 : 0;
  const txPct = scale > 0 ? (n.txBytesPerSec / scale) * 100 : 0;
  const speedLabel = n.speedMbps
    ? n.speedMbps >= 1000
      ? `${(n.speedMbps / 1000).toFixed(n.speedMbps % 1000 === 0 ? 0 : 1)} Gb/s`
      : `${n.speedMbps} Mb/s`
    : null;
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between text-xs">
        <span className="font-mono font-medium">
          {n.iface}
          {speedLabel && <span className="ml-2 text-[10px] text-muted-foreground">{speedLabel}</span>}
          {n.speedMbps === null && (
            <span
              className="ml-2 text-[10px] text-muted-foreground underline decoration-dotted cursor-help"
              title="No negotiable link speed for this interface (virtual, bonded or wireless). The bars are relative to the busiest interface, not the wire."
            >
              rel
            </span>
          )}
        </span>
        <span className="font-mono">
          <span className="text-emerald-500">↓ {fmtRate(n.rxBytesPerSec)}/s</span>
          <span className="mx-2 text-muted-foreground">·</span>
          <span className="text-blue-500">↑ {fmtRate(n.txBytesPerSec)}/s</span>
        </span>
      </div>
      <Track pct={rxPct} color={rxPct > 90 ? "bg-red-500" : rxPct > 70 ? "bg-yellow-500" : "bg-emerald-500"} />
      <Track pct={txPct} color={txPct > 90 ? "bg-red-500" : txPct > 70 ? "bg-yellow-500" : "bg-blue-500"} />
    </div>
  );
}

/**
 * Network Traffic panel in the same rhythm as the CPU and Memory panels: a
 * one-line fleet total, then the busiest interfaces ranked with utilisation
 * bars. Interfaces that reported no traffic at all are counted, not listed —
 * a container host can carry 250 idle veths, and 250 empty rows help nobody.
 */
export function NetSummary({ nics }: { nics: NetInfo[] }) {
  if (nics.length === 0) return <p className="text-xs text-muted-foreground">No network interfaces reporting</p>;
  const totalRx = nics.reduce((s, n) => s + n.rxBytesPerSec, 0);
  const totalTx = nics.reduce((s, n) => s + n.txBytesPerSec, 0);
  const ranked = [...nics].sort((a, b) => b.rxBytesPerSec + b.txBytesPerSec - (a.rxBytesPerSec + a.txBytesPerSec));
  const busy = ranked.filter((n) => n.rxBytesPerSec + n.txBytesPerSec > 0);
  const shown = busy.slice(0, 8);
  const hidden = busy.length - shown.length;
  const idle = nics.length - busy.length;
  const peak = busy.length > 0 ? Math.max(busy[0]!.rxBytesPerSec + busy[0]!.txBytesPerSec, 1) : 1;
  return (
    <>
      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span className="font-mono text-foreground font-medium">
          ↓ {fmtRate(totalRx)}/s
          <span className="mx-2 text-muted-foreground">·</span>
          ↑ {fmtRate(totalTx)}/s
        </span>
        <span className="font-mono">
          {busy.length}/{nics.length} active
        </span>
      </div>
      <div className="space-y-2">
        {shown.map((n) => (
          <NetRow key={n.iface} n={n} fallbackScaleBytes={peak} />
        ))}
      </div>
      {(hidden > 0 || idle > 0) && (
        <details className="text-[10px] text-muted-foreground">
          <summary className="cursor-pointer select-none">
            {hidden > 0 && `${hidden} quieter active interface${hidden === 1 ? "" : "s"} hidden. `}
            {idle > 0 && `${idle} idle this sample. `}
            {hidden > 0 && "Show all."}
          </summary>
          <div className="mt-1 space-y-2">
            {ranked.map((n) => (
              <NetRow key={n.iface} n={n} fallbackScaleBytes={peak} />
            ))}
          </div>
        </details>
      )}
    </>
  );
}
