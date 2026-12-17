/**
 * Assembling command lines out of a raw keyboard stream.
 *
 * The browser terminal forwards whatever the user presses, one WebSocket frame at
 * a time, and a frame boundary can land anywhere: between the two bytes of an
 * escape sequence, in the middle of a paste, or right after a `ESC[` with the
 * final byte arriving in the next frame. To filter or record a *command line* we
 * have to reassemble one, which means being a small, deliberately incomplete
 * line editor.
 *
 * Why that is not enough to be a security boundary, said up front because the UI
 * says it too:
 *
 *  - The shell keeps its own line buffer. Anything the shell can reconstruct
 *    without us seeing every character — history recall (`Up` then `Enter`), tab
 *    completion, a shell function or alias, `!!`, a variable — never passes
 *    through this parser as text. `Up` + `Enter` submits last week's command and
 *    our candidate string is empty.
 *  - A shell is by definition a gadget for defeating a string matcher. `r''m -rf /`,
 *    `$(echo cm0=|base64 -d)`, a heredoc into `bash`, `perl -e`, an editor's
 *    `!sh`: all of these are a single keystroke away and none of them look like
 *    `rm -rf /`.
 *
 * So this module's job is to make the *obvious* things visible — the command as
 * typed, in order, with the trivial concealments (backspaces, arrow-key edits,
 * split frames, `sudo` prefixes, quoting) accounted for — and to report honestly,
 * through `historyRecallUsed` and `unparsedInput`, when it could NOT see what was
 * submitted. Callers then decide what an unseeable submission means.
 */

/** Edit key → action. Keys not listed are appended to the buffer. */
const CTRL_C = "\u0003"; // interrupt: discard the line
const CTRL_U = "\u0015"; // kill line
const CTRL_W = "\u0017"; // delete word backwards
const CTRL_A = "\u0001"; // beginning of line
const CTRL_E = "\u0005"; // end of line
const CTRL_K = "\u000b"; // kill to end of line
const CTRL_L = "\u000c"; // redraw: no effect on the buffer
const BS = "\u0008";
const DEL = "\u007f";
const CR = "\r";
const LF = "\n";
const TAB = "\t";
const ESC = "\u001b";

export interface InputLineResult {
  /** Complete lines the user submitted, in order. */
  lines: string[];
  /** Ctrl-C (or an equivalent) cleared the pending line. */
  interrupted: boolean;
  /**
   * Up/Down arrow (history) or a completion (Tab) was seen since the last
   * submission. A line submitted after this flag is set may contain text the
   * shell produced, not text the user typed — i.e. we did not see the whole
   * command. Filters use this; it is also recorded so a reviewer can tell.
   */
  historyRecallUsed: boolean;
  /** Bytes that could not be interpreted as line editing at all. */
  unparsedBytes: number;
}

export interface InputLineTracker {
  /** Feed one inbound frame. Returns what (if anything) was submitted. */
  push(chunk: string): InputLineResult;
  /** Current pending text (for display/diagnostics only). */
  pending(): string;
  reset(): void;
  /** Discard a pending line (called when the filter blocks a command). */
  clear(): InputLineResult;
}

const MAX_PENDING = 8192;
const HISTORY_IDLE_FLUSH_MS = 1500;

/**
 * Stateful tracker, one per live terminal session.
 *
 * The cursor index is the point of the whole exercise. `bash` readline lets you
 * press Left, Left, type `x`, Right, Right, Backspace — and a matcher that only
 * appends characters would see a different string from the one submitted.
 * Tracking a cursor position inside the line makes "editing the middle of a
 * command" produce the command the shell will actually run.
 */
export function createInputLineTracker(options: { maxPending?: number } = {}): InputLineTracker {
  const maxPending = options.maxPending ?? MAX_PENDING;
  let chars: string[] = []; // grapheme-ish units, never splitting a surrogate pair
  let cursor = 0;
  let sawHistory = false;
  // A client in cooked mode sends "\r\n" for Enter; a raw one sends "\r". Without
  // this, "\r\n" would submit twice.
  let lastWasSubmit = false;
  // A partial escape sequence held between frames. Per tracker: two operators on
  // two hosts must not splice each other's half-sequences together.
  let carry = "";

  const graphemes = (text: string): string[] => Array.from(text);

  function insert(text: string): void {
    for (const g of graphemes(text)) {
      if (chars.length >= maxPending) {
        // A line this long is either a paste or an attempt to exhaust memory.
        // Keep collecting it (so the shell still works) but stop growing.
        return;
      }
      chars.splice(cursor, 0, g);
      cursor += 1;
    }
  }

  function backspace(): void {
    if (cursor > 0) {
      cursor -= 1;
      chars.splice(cursor, 1);
    }
  }

  function deleteForward(): void {
    chars.splice(cursor, 1);
  }

  function killToStart(): void {
    chars.splice(0, cursor);
    cursor = 0;
  }

  function killWord(): void {
    while (cursor > 0 && /\s/.test(chars[cursor - 1] ?? "")) {
      cursor -= 1;
      chars.splice(cursor, 1);
    }
    while (cursor > 0 && !/\s/.test(chars[cursor - 1] ?? "")) {
      cursor -= 1;
      chars.splice(cursor, 1);
    }
  }

  function take(): InputLineResult {
    const line = chars.join("");
    const result: InputLineResult = {
      lines: line.length > 0 ? [line] : [],
      interrupted: false,
      historyRecallUsed: sawHistory,
      // A partial escape sequence carried across frames is pending, not
      // unparseable. It is only counted when the tracker gives up on it.
      unparsedBytes: 0,
    };
    chars = [];
    cursor = 0;
    sawHistory = false;
    return result;
  }

  /** Consume an escape sequence starting at index i. Returns characters used. */
  function consumeEscape(seq: string, i: number): { consumed: number; kind: "nav" | "other" | "truncated" } {
    const next = seq[i + 1];
    if (next === undefined) return { consumed: 1, kind: "truncated" };
    if (next === "O") {
      // SS3: ESC O A/B/C/D = Up/Down/Right/Left.
      const third = seq[i + 2];
      if (third === undefined) return { consumed: 2, kind: "truncated" };
      return { consumed: 3, kind: applyNav(third) };
    }
    if (next !== "[") {
      // Meta-x (ESC x): treat as the literal character, which is what most shells do.
      const third = seq[i + 2];
      if (third === undefined) return { consumed: 2, kind: "truncated" };
      insert(third);
      return { consumed: 3, kind: "other" };
    }
    // CSI: ESC [ <params> <final>. Collect until a final byte in @-~.
    let j = i + 2;
    while (j < seq.length && seq[j]! >= "0" && seq[j]! <= "?") j += 1;
    if (j >= seq.length) return { consumed: seq.length - i, kind: "truncated" };
    const finalCode = seq.charCodeAt(j);
    const params = seq.slice(i + 2, j);
    const consumed = j - i + 1;

    switch (finalCode) {
      case 0x44: // D left
        cursor = Math.max(0, cursor - parseCount(params, 1));
        return { consumed, kind: "nav" };
      case 0x43: // C right
        cursor = Math.min(chars.length, cursor + parseCount(params, 1));
        return { consumed, kind: "nav" };
      case 0x41: // A history up
        sawHistory = true;
        return { consumed, kind: "nav" };
      case 0x42: // B history down
        sawHistory = true;
        return { consumed, kind: "nav" };
      case 0x48: // H
        cursor = 0;
        return { consumed, kind: "nav" };
      case 0x46: // F
        cursor = chars.length;
        return { consumed, kind: "nav" };
      case 0x4d: // M delete character
        deleteForward();
        return { consumed, kind: "nav" };
      case 0x4b: // K kill to end of line
        chars.splice(cursor);
        return { consumed, kind: "nav" };
      case 0x4a: // J clear to end of screen: no buffer effect
        return { consumed, kind: "nav" };
      default:
        // Any other CSI (mode set/reset, colours, bracketed paste, kitty keys)
        // has no effect on the line editor's buffer.
        if (params.includes("2004")) return { consumed, kind: "other" };
        if (params.startsWith("?1049") || params.startsWith("?1047") || params.startsWith("?47")) {
          return { consumed, kind: "other" };
        }
        return { consumed, kind: "other" };
    }
  }

  function applyNav(c: string | undefined): "nav" | "other" {
    switch (c) {
      case "A":
      case "B":
        sawHistory = true;
        return "nav";
      case "C":
        cursor = Math.min(chars.length, cursor + 1);
        return "nav";
      case "D":
        cursor = Math.max(0, cursor - 1);
        return "nav";
      case "H":
        cursor = 0;
        return "nav";
      case "F":
        cursor = chars.length;
        return "nav";
      default:
        return "other";
    }
  }

  return {
    push(chunk: string): InputLineResult {
      const collected: string[] = [];
      let interrupted = false;
      let historyRecall = sawHistory;
      let unparsedLocal = 0;
      // An escape sequence split across frames arrives as a lone trailing ESC
      // (or ESC [, ...) — stash it so the next frame completes it instead of
      // being mistaken for a Meta prefix.
      let seq = carry + (chunk ?? "");
      carry = "";

      let i = 0;
      while (i < seq.length) {
        const ch = seq[i]!;
        if (ch === ESC) {
          // Peek: if the escape sequence is incomplete, carry it to the next frame.
          const remaining = seq.slice(i);
          if (isIncompleteEscape(remaining)) {
            carry = remaining;
            break;
          }
          const res = consumeEscape(seq, i);
          if (res.kind === "truncated") {
            // An escape sequence we could not resolve is swallowed rather than
            // inserted, so stray bytes cannot poison the candidate line. It is
            // counted, because "something arrived that we could not read" is a
            // fact a reviewer needs.
            unparsedLocal += res.consumed;
          }
          i += res.consumed;
          continue;
        }
        if (ch === CR) {
          // Take the line. A following LF is part of the same Enter. An empty
          // line (a bare Enter) is not a command and is not reported as one —
          // otherwise a session's transcript fills with blank submissions.
          const line = chars.join("");
          if (line.length > 0) collected.push(line);
          chars = [];
          cursor = 0;
          historyRecall = historyRecall || sawHistory;
          sawHistory = false;
          lastWasSubmit = true;
          i += 1;
          if (seq[i] === LF) i += 1;
          continue;
        }
        if (ch === LF) {
          // Some pty modes deliver LF (ICRNL off). Treat it as a submission too,
          // but never twice for the same Enter (handled above).
          if (lastWasSubmit) {
            lastWasSubmit = false;
            i += 1;
            continue;
          }
          const lfLine = chars.join("");
          if (lfLine.length > 0) collected.push(lfLine);
          chars = [];
          cursor = 0;
          historyRecall = historyRecall || sawHistory;
          sawHistory = false;
          i += 1;
          continue;
        }
        lastWasSubmit = false;
        if (ch === CTRL_C) {
          const taken = take();
          interrupted = true;
          historyRecall = historyRecall || taken.historyRecallUsed;
          i += 1;
          continue;
        }
        if (ch === CTRL_U) {
          killToStart();
          i += 1;
          continue;
        }
        if (ch === CTRL_W) {
          killWord();
          i += 1;
          continue;
        }
        if (ch === CTRL_K) {
          chars.splice(cursor);
          i += 1;
          continue;
        }
        if (ch === CTRL_A) {
          cursor = 0;
          i += 1;
          continue;
        }
        if (ch === CTRL_E) {
          cursor = chars.length;
          i += 1;
          continue;
        }
        if (ch === CTRL_L) {
          i += 1;
          continue;
        }
        if (ch === BS || ch === DEL) {
          backspace();
          i += 1;
          continue;
        }
        if (ch === TAB) {
          // Completion is performed by the shell: text we will never see.
          sawHistory = true;
          i += 1;
          continue;
        }
        // Printable text (and anything else unknown) goes in the buffer, so an
        // unrecognised control byte still reaches the shell as the user intended.
        if (ch.codePointAt(0)! < 0x20) {
          i += 1;
          continue;
        }
        insert(ch);
        i += 1;
      }

      if (collected.length === 0 && historyRecall) sawHistory = true;
      return {
        lines: collected,
        interrupted,
        historyRecallUsed: historyRecall,
        unparsedBytes: unparsedLocal,
      };
    },

    pending() {
      return chars.join("");
    },

    reset() {
      chars = [];
      cursor = 0;
      sawHistory = false;
      lastWasSubmit = false;
      carry = "";
    },

    clear() {
      const result = take();
      result.interrupted = true;
      return result;
    },
  };
}

function isIncompleteEscape(seq: string): boolean {
  if (seq.length < 2) return true;
  const second = seq[1];
  if (second === "[" || second === "O") {
    if (seq.length < 3) return true;
    if (second === "O") return false;
    let j = 2;
    while (j < seq.length && seq[j]! >= "0" && seq[j]! <= "?") j += 1;
    return j >= seq.length;
  }
  // ESC + one more byte is a complete Meta sequence.
  return seq.length < 3;
}

/** `CSI <n> …` parameter, defaulting to 1, clamped so a huge count can't stall us. */
function parseCount(raw: string, fallback: number): number {
  const n = parseInt(raw, 10);
  if (!Number.isFinite(n) || n < 0) return fallback;
  return Math.min(n, 4096);
}

/**
 * Flush interval for the "dangling line" case: a user types a command and the
 * frame carrying Enter is lost (a dropped socket, a client that sends `\r` in one
 * frame and never another). Exposing `pending()` after this long is what lets the
 * transcript still show what was typed, marked as unconfirmed.
 */
export const INPUT_FLUSH_IDLE_MS = HISTORY_IDLE_FLUSH_MS;

/**
 * Does this output chunk switch the terminal into the alternate screen
 * (vim/less/top/emacs)? While it is on, keypresses belong to a full-screen
 * program rather than a shell prompt, so there is no "command line" to read:
 * the filter is reported as not-in-effect rather than silently doing nothing.
 */
export function alternateScreenChange(data: string): "enter" | "leave" | null {
  const text = data ?? "";
  if (/\u001b\[\??(?:1049|1047|47)h/.test(text)) return "enter";
  if (/\u001b\[\??(?:1049|1047|47)l/.test(text)) return "leave";
  return null;
}
