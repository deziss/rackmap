/**
 * asciicast v1.1 — the format `asciinema play` and asciinema-player read.
 *
 * Two decisions in here that look fussy and are not:
 *
 *  1. **Timestamps are seconds since the recording started.** v1 and v2 both
 *     spell the field "delay"/"time" and mean cumulative, not inter-event. A
 *     player given deltas renders a session that appears to run in fast-forward —
 *     the recording still "works", which is what makes the bug dangerous: you only
 *     find out when someone replays a session they are investigating.
 *  2. **The `.cast` is append-only.** asciinema refuses a header it cannot seek
 *     back to, and rewriting the first line of a multi-megabyte file to add
 *     `duration` risks destroying the recording it is annotating. So the header is
 *     written once with what we know at open time, and the facts learned at close
 *     (duration, exit reason, byte counts) go in the database row and a sibling
 *     `.index.json`. The `.cast` is then a genuinely immutable artifact, which is
 *     what you want from something that may end up as evidence.
 *
 * Text is stored as JSON strings, so control characters arrive as `\u001b`
 * escapes: the file is valid UTF-8 JSON lines and survives being grepped, tar'd,
 * or shipped in a backup without a byte of it being interpreted by a transport.
 */

export const ASCIICAST_VERSION = 1;

export type AsciicastEvent = "o" | "i" | "r" | "t" | "m";

export interface AsciicastHeader {
  version: number;
  width: number;
  height: number;
  /** Idle-time limit the recorder was configured with; the v1 player uses it for pacing. */
  stdout: number;
  stdin: number;
  title: string;
  env: Record<string, string>;
  theme?: { fg?: string; bg?: string };
}

export function buildHeader(input: {
  width: number;
  height: number;
  title: string;
  idleTimeLimitMs?: number | null;
  env?: Record<string, string>;
}): AsciicastHeader {
  return {
    version: ASCIICAST_VERSION,
    width: clampDim(input.width),
    height: clampDim(input.height),
    stdout: msToSeconds(input.idleTimeLimitMs),
    stdin: msToSeconds(input.idleTimeLimitMs),
    title: input.title,
    env: input.env ?? { TERM: "xterm-256color" },
  };
}

function clampDim(value: number): number {
  if (!Number.isFinite(value) || value < 1) return 80;
  return Math.min(Math.trunc(value), 10_000);
}

function msToSeconds(ms: number | null | undefined): number {
  if (typeof ms !== "number" || !Number.isFinite(ms) || ms <= 0) return 0;
  return round6(ms / 1000);
}

/**
 * Six decimals. asciinema's own recorder uses microsecond precision; more than
 * that is noise from JS timers, and rounding keeps a re-read of a recording
 * byte-identical to what was written.
 */
function round6(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function encodeHeader(header: AsciicastHeader): string {
  return `${JSON.stringify(header)}\n`;
}

/** One `[seconds, type, data]` line. `at` is seconds since the recording began. */
export function encodeEvent(at: number, type: AsciicastEvent, data: string): string {
  return `${JSON.stringify([round6(Math.max(0, at)), type, data])}\n`;
}

/** A resize event's payload is `"<cols>x<rows>"` — the format v1 players parse. */
export function encodeResize(at: number, cols: number, rows: number): string {
  return encodeEvent(at, "r", `${clampDim(cols)}x${clampDim(rows)}`);
}

export interface DecodedEvent {
  at: number;
  type: AsciicastEvent;
  data: string;
}

export interface ParsedRecording {
  header: AsciicastHeader;
  events: DecodedEvent[];
  truncated: boolean;
}

/**
 * Parse an entire `.cast` back. Used by the replay API and by the tests that
 * prove capture fidelity: a recording nobody can read back is not a recording.
 */
export function parseAsciicast(text: string): ParsedRecording {
  const lines = (text ?? "").split("\n").filter((l) => l.trim().length > 0);
  if (lines.length === 0) throw new Error("Recording file is empty.");
  const header = JSON.parse(lines[0] ?? "") as AsciicastHeader;
  if (typeof header !== "object" || header === null || typeof header.width !== "number") {
    throw new Error("Recording file has no asciicast header.");
  }
  const events: DecodedEvent[] = [];
  let truncated = false;
  for (const line of lines.slice(1)) {
    try {
      const raw: unknown = JSON.parse(line);
      if (!Array.isArray(raw) || raw.length < 3) {
        truncated = true;
        continue;
      }
      const [at, type, data] = raw as [unknown, unknown, unknown];
      if (typeof at !== "number" || typeof type !== "string" || typeof data !== "string") {
        truncated = true;
        continue;
      }
      events.push({ at, type: type as AsciicastEvent, data });
    } catch {
      // A torn last line is expected when a worker was killed mid-write; the
      // player is supposed to stop there, and we say so rather than pretending
      // the recording is complete.
      truncated = true;
    }
  }
  return { header, events, truncated };
}

/**
 * Rebuild what the operator saw, for full-text search and for the transcript view.
 *
 * Control sequences are stripped down to what a human would recognise: the
 * `ESC[…` sequences become nothing (a terminal, not a text file, is what interprets
 * them) but a carriage-return + line-feed pair becomes a line break, because that
 * is exactly where the terminal moved to a new line. This is deliberately *not* a
 * terminal emulator: the pixel-accurate view is the `.cast` replay. This is for
 * "what did they run and what came back", so it must stay readable and cheap.
 */
export function renderTextTranscript(
  events: DecodedEvent[],
  opts: { includeInput?: boolean; includeBlockedNotice?: boolean; maxBytes?: number } = {},
): { text: string; truncated: boolean } {
  const includeInput = opts.includeInput ?? true;
  const maxBytes = opts.maxBytes ?? 2_000_000;
  const includeBlockedNotice = opts.includeBlockedNotice ?? true;
  const out: string[] = [];
  let size = 0;
  let truncated = false;

  for (const ev of events) {
    // The transcript carries three kinds of line: host output, what the operator
    // typed (echoed), and a marker for a command the filter refused. Resize events
    // are geometry, not text, and are skipped.
    if (ev.type === "i" && !includeInput) continue;
    if (ev.type === "m" && !includeBlockedNotice) continue;
    if (ev.type !== "o" && ev.type !== "i" && ev.type !== "m") continue;

    const chunk = ev.type === "m" ? `\n[blocked] ${ev.data}\n` : stripTerminalControl(ev.data);
    if (!chunk) continue;
    if (size + chunk.length > maxBytes) {
      truncated = true;
      break;
    }
    size += chunk.length;
    out.push(chunk);
  }
  return { text: out.join(""), truncated };
}

const CSI = /\u001b\[[0-9;:?]*[ -/]*[@-~]/g;
const OSC = /\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/g;
const ESC_OTHER = /\u001b[@-Z\\-_]/g;
const BACKSPACE_RUN = /[\b\u007f]+/g;

/**
 * Terminal output is not a text file, and pretending otherwise produces a
 * transcript full of `[[H` junk. This removes the sequences that only move a
 * cursor or set a colour and keeps printable text and newlines. A real emulator
 * is what the player is for.
 */
export function stripTerminalControl(text: string): string {
  return (text ?? "")
    .replace(OSC, "")
    .replace(CSI, "")
    .replace(ESC_OTHER, "")
    // Backspace-based in-place editing (a shell's readline redraw) would otherwise
    // leave every deleted character in the transcript.
    .replace(BACKSPACE_RUN, "")
    // A bare CR is "redraw this line"; without a following LF that means the next
    // bytes replace what came before. Collapsing CR-then-LF to a newline and
    // dropping lone CRs keeps the transcript readable either way.
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "")
    // Retain tabs and printable ranges; drop other C0 controls.
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g, "");
}

export const CAST_CONTENT_TYPE = "application/x-asciicast";
