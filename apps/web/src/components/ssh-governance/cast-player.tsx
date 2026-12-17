import { useEffect, useRef, useState } from "react";
import { AlertTriangle, Pause, Play } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { fetchCastText } from "@/lib/ssh-governance-api";
import { cn } from "@/lib/utils";

/**
 * A minimal asciicast v1.1 player, with no new dependency.
 *
 * It fetches the same `.cast` file the Download button offers
 * (`GET /api/v1/ssh-sessions/:id/cast`) and parses the JSONL itself: line 1 is a
 * header object `{version, width, height, …}` and every following line is
 * `[seconds, type, data]`, where type is `o` (output), `i` (input), `r` (resize)
 * or `m` — a note the recorder inserted, e.g. a blocked command or a command
 * recalled from shell history. `o` events are scheduled at their own timestamps;
 * `m` events render as a visible marker.
 *
 * This is deliberately NOT a terminal emulator: output is concatenated into a
 * `<pre>`. `stripAnsi` removes the obvious cursor/colour sequences so the text
 * stays readable, and the caption says plainly what the view is and is not.
 */

export interface CastHeader {
  version?: number;
  width?: number;
  height?: number;
  title?: string;
}

export interface CastChunk {
  at: number;
  kind: "o" | "m";
  text: string;
}

export interface ParsedCast {
  header: CastHeader | null;
  chunks: CastChunk[];
  totalSec: number;
  counts: { o: number; i: number; r: number; m: number; other: number };
  truncated: boolean;
}

const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const CSI = /\u001b\[[0-9;?]*[ -/]*[@-~]/g;

function stripAnsi(text: string): string {
  return text.replace(OSC, "").replace(CSI, "");
}

function formatClock(sec: number): string {
  const s = Math.max(0, Math.floor(sec));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const r = s % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${h}:${pad(m)}:${pad(r)}` : `${m}:${pad(r)}`;
}

/** Parse an asciicast v1.1 JSONL body. Throws only when there is no usable header. */
export function parseCast(text: string): ParsedCast {
  const lines = text.split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error("The recording file is empty.");

  let header: CastHeader | null = null;
  const rawHeader = lines[0] ?? "";
  try {
    const parsed = JSON.parse(rawHeader) as unknown;
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
      const h = parsed as Record<string, unknown>;
      header = {
        version: typeof h.version === "number" ? h.version : undefined,
        width: typeof h.width === "number" ? h.width : undefined,
        height: typeof h.height === "number" ? h.height : undefined,
        title: typeof h.title === "string" ? h.title : undefined,
      };
    }
  } catch {
    /* fall through: no header object, no replay */
  }
  if (!header || typeof header.width !== "number") {
    throw new Error("This file is not an asciicast recording (the first line is not a header object).");
  }

  const chunks: CastChunk[] = [];
  const counts = { o: 0, i: 0, r: 0, m: 0, other: 0 };
  let totalSec = 0;
  let truncated = false;

  for (const line of lines.slice(1)) {
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      // A torn last line is expected when a worker was killed mid-write: the
      // player stops there and says so instead of pretending the file was whole.
      truncated = true;
      continue;
    }
    if (!Array.isArray(raw) || raw.length < 3) {
      truncated = true;
      continue;
    }
    const [at, type, data] = raw as [unknown, unknown, unknown];
    if (typeof at !== "number" || typeof type !== "string" || typeof data !== "string") {
      truncated = true;
      continue;
    }
    totalSec = Math.max(totalSec, at);
    if (type === "o") {
      counts.o += 1;
      chunks.push({ at, kind: "o", text: stripAnsi(data) });
    } else if (type === "m") {
      counts.m += 1;
      chunks.push({ at, kind: "m", text: data });
    } else if (type === "i") {
      counts.i += 1;
    } else if (type === "r") {
      counts.r += 1;
    } else {
      counts.other += 1;
    }
  }

  return { header, chunks, totalSec, counts, truncated };
}

const SPEEDS = [1, 2, 4] as const;

type LoadState =
  | { status: "loading" }
  | { status: "error"; error: string }
  | { status: "ready"; cast: ParsedCast };

export function CastPlayer({ sessionId, className }: { sessionId: number; className?: string }) {
  const [state, setState] = useState<LoadState>({ status: "loading" });
  const [time, setTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [speed, setSpeed] = useState<(typeof SPEEDS)[number]>(1);
  const [jump, setJump] = useState("");
  const anchorRef = useRef<{ wall: number; from: number } | null>(null);
  const scrollerRef = useRef<HTMLPreElement>(null);

  useEffect(() => {
    const ac = new AbortController();
    setState({ status: "loading" });
    setTime(0);
    setPlaying(false);
    fetchCastText(sessionId, ac.signal)
      .then((text) => setState({ status: "ready", cast: parseCast(text) }))
      .catch((err: unknown) => {
        if (err instanceof DOMException && err.name === "AbortError") return;
        setState({ status: "error", error: err instanceof Error ? err.message : String(err) });
      });
    return () => ac.abort();
  }, [sessionId]);

  const total = state.status === "ready" ? state.cast.totalSec : 0;

  // Playback clock: position = where we started + (elapsed wall time × speed).
  // `time` is read only when playback (re)starts, so re-running this effect on
  // every tick would re-anchor the clock and the replay would never advance.
  useEffect(() => {
    if (!playing || total <= 0) return;
    anchorRef.current = { wall: performance.now(), from: time };
    const tick = window.setInterval(() => {
      const anchor = anchorRef.current;
      if (!anchor) return;
      const next = anchor.from + ((performance.now() - anchor.wall) / 1000) * speed;
      if (next >= total) {
        setTime(total);
        setPlaying(false);
      } else {
        setTime(next);
      }
    }, 60);
    return () => {
      window.clearInterval(tick);
      anchorRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playing, speed, total]);

  useEffect(() => {
    const el = scrollerRef.current;
    if (el && playing) el.scrollTop = el.scrollHeight;
  }, [time, playing]);

  if (state.status === "loading") return <Skeleton className="h-56 w-full" />;
  if (state.status === "error") {
    return (
      <div className="text-xs text-destructive rounded-lg border border-destructive/40 bg-destructive/10 px-3 py-2.5">
        The recording could not be loaded: {state.error}
      </div>
    );
  }

  const cast = state.cast;
  const atEnd = time >= total;
  const visible = cast.chunks.filter((c) => c.at <= time);

  function seek(next: number) {
    const clamped = Number.isFinite(next) ? Math.max(0, Math.min(total, next)) : 0;
    setTime(clamped);
    anchorRef.current = { wall: performance.now(), from: clamped };
  }

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          variant="outline"
          className="h-7 gap-1.5 text-xs"
          disabled={total <= 0}
          onClick={() => {
            if (!playing && atEnd) seek(0);
            setPlaying((p) => !p);
          }}
        >
          {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
          {playing ? "Pause" : total <= 0 ? "Nothing to play" : atEnd ? "Replay" : "Play"}
        </Button>
        <div className="text-xs font-mono tabular-nums text-muted-foreground w-28 shrink-0">
          {formatClock(time)} / {formatClock(total)}
        </div>
        <input
          type="range"
          min={0}
          max={Math.max(total, 0.001)}
          step={0.1}
          value={Math.min(time, total)}
          onChange={(e) => seek(Number(e.target.value))}
          className="flex-1 min-w-32 accent-primary"
          aria-label="Scrub the recording"
        />
        <div className="flex items-center gap-1 shrink-0">
          {SPEEDS.map((s) => (
            <button
              key={s}
              type="button"
              onClick={() => setSpeed(s)}
              className={cn(
                "px-1.5 py-0.5 rounded text-[11px] font-mono border",
                speed === s
                  ? "border-primary/60 bg-primary/15 text-primary"
                  : "border-white/10 text-muted-foreground hover:bg-white/5",
              )}
            >
              {s}x
            </button>
          ))}
        </div>
        <form
          className="flex items-center gap-1 shrink-0"
          onSubmit={(e) => {
            e.preventDefault();
            seek(Number(jump));
          }}
        >
          <Input
            value={jump}
            onChange={(e) => setJump(e.target.value)}
            placeholder="jump to s"
            className="h-7 w-24 text-xs font-mono"
            inputMode="decimal"
          />
        </form>
      </div>

      <div className="flex flex-wrap items-center gap-2 text-[11px] text-muted-foreground">
        <span className="font-mono">
          {cast.header?.width ?? "?"}×{cast.header?.height ?? "?"}
        </span>
        <span>·</span>
        <span>{cast.counts.o} output events</span>
        <span>·</span>
        <span>{cast.counts.i} input events (kept in the file, not rendered here)</span>
        {cast.counts.m > 0 && <span className="text-amber-400">· {cast.counts.m} recorder notes</span>}
        {cast.truncated && (
          <span className="flex items-center gap-1 text-amber-400">
            <AlertTriangle className="h-3 w-3" /> the file is truncated or has unreadable lines — this is all of what survived
          </span>
        )}
      </div>

      <pre
        ref={scrollerRef}
        className={cn(
          "max-h-[420px] overflow-auto rounded-lg border border-zinc-800 bg-zinc-950 p-3 font-mono text-[11px] leading-[1.35] whitespace-pre-wrap break-all text-zinc-200",
          className,
        )}
      >
        {visible.length === 0 ? (
          <span className="text-zinc-500">
            {cast.chunks.length === 0 ? "This recording contains no output." : "Press play, or drag the bar to jump ahead."}
          </span>
        ) : (
          visible.map((c, i) =>
            c.kind === "m" ? (
              <span key={i} className="block my-1 rounded bg-amber-500/15 text-amber-300 px-1.5 py-0.5">
                ▌ {formatClock(c.at)} recorder note: {c.text}
              </span>
            ) : (
              <span key={i}>{c.text}</span>
            ),
          )
        )}
      </pre>
      <p className="text-[11px] text-muted-foreground">
        Plain-text replay: <span className="font-mono">o</span> events are concatenated in time order and{" "}
        <span className="font-mono">m</span> events are shown as notes, so a full-screen program looks like junk here.
        Download the <span className="font-mono">.cast</span> for the byte-exact recording.
      </p>
    </div>
  );
}
