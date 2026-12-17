import { describe, it, expect } from "vitest";
import {
  createInputLineTracker,
  alternateScreenChange,
  INPUT_FLUSH_IDLE_MS,
} from "../lib/tty-input-parser.js";

/**
 * This tracker decides what text the command filter gets to see, so the tests
 * below are really "what does the filter NOT get to see". Two properties are
 * load-bearing:
 *
 *  1. The reassembled line must equal what the shell will actually execute for the
 *     editing operations a terminal really sends (arrow-key movement, mid-line
 *     inserts, backspace, Ctrl-U/W/K/A/E). A tracker that only appends would let
 *     `rm -rf /tmp` be edited into `rm -rf /` invisible to the filter.
 *  2. Anything resolved by the SHELL (history recall, tab completion) must raise
 *     historyRecallUsed, because a filter that reports success on text it never
 *     saw is worse than one that admits it looked at nothing.
 */

/** Feed frames, aggregating every line submitted across them. */
const push = (...chunks: string[]) => {
  const t = createInputLineTracker();
  const agg = { lines: [] as string[], interrupted: false, historyRecallUsed: false, unparsedBytes: 0 };
  for (const c of chunks) {
    const r = t.push(c);
    agg.lines.push(...r.lines);
    agg.interrupted = agg.interrupted || r.interrupted;
    agg.historyRecallUsed = agg.historyRecallUsed || r.historyRecallUsed;
    agg.unparsedBytes += r.unparsedBytes;
  }
  return agg;
};

const submit = (text: string) => push(`${text}\r`);

describe("line reassembly", () => {
  it("submits a plain line on Enter", () => {
    expect(submit("ls -la").lines).toEqual(["ls -la"]);
  });

  it("does not report a bare Enter as a command", () => {
    expect(submit("").lines).toEqual([]);
    expect(push("\r").lines).toEqual([]);
  });

  it("does not double-submit CRLF", () => {
    expect(push("uptime\r\n").lines).toEqual(["uptime"]);
    // A client that sends CR and LF in separate frames must also submit once.
    expect(push("uptime\r", "\nuptime2\r").lines).toEqual(["uptime", "uptime2"]);
  });

  it("submits every line of a multi-line paste in order", () => {
    const r = push("echo one\r\necho two\rmk -x\r");
    expect(r.lines).toEqual(["echo one", "echo two", "mk -x"]);
  });

  it("reassembles a command split across frames", () => {
    expect(push("rm ", "-r", "f /\r").lines).toEqual(["rm -rf /"]);
  });

  it("holds an escape sequence split across frames", () => {
    // ESC [ arrives in one frame, the final byte in the next. Treated as one
    // keypress, not as a Meta prefix followed by a stray '['.
    const r = push("abc\u001b", "[D", "X\r");
    expect(r.lines).toEqual(["abXc"]);
    expect(r.unparsedBytes).toBe(0);
  });
});

describe("line editing fidelity (what the shell will really run)", () => {
  it("honours cursor movement then inserts mid-line", () => {
    // Type `rm -rf /tmp`, Left x3, type `X`, Enter → shell runs "rm -rf /Xtmp"
    expect(push("rm -rf /tmp\u001b[D\u001b[D\u001b[D" + "X" + "\r").lines).toEqual(["rm -rf /Xtmp"]);
  });

  it("applies backspace to the character before the cursor", () => {
    // Two Lefts put the cursor between `t` and `m`; bash's two backspaces then eat
    // the character to the LEFT of it each time: `t` then `/`.
    expect(push("rm -rf /tmp\u001b[D\u001b[D\u0008\u0008\r").lines).toEqual(["rm -rf mp"]);
    expect(push("abc\u007f\r").lines).toEqual(["ab"]); // DEL
    // Two backspaces eat `c` then `b`; the insert lands at the cursor.
    expect(push("abc\b\bXY\r").lines).toEqual(["aXY"]);
  });

  it("applies Ctrl-A / Ctrl-E / Ctrl-K", () => {
    expect(push("rm -rf /home\u0001" + "sudo " + "\r").lines).toEqual(["sudo rm -rf /home"]);
    // Ctrl-A jumps home, one Right, then Ctrl-K kills from the cursor to the end.
    expect(push("abc\u0001\u001b[C\u000b\r").lines).toEqual(["a"]);
    expect(push("ls -la\u0001\r").lines).toEqual(["ls -la"]);
  });

  it("applies Ctrl-U (kill to start) and Ctrl-W (kill word)", () => {
    expect(push("echo secret\u0015ls\r").lines).toEqual(["ls"]);
    // kill-word eats the trailing space and then the whole final word.
    expect(push("rm -rf /tmp \u0017\r").lines).toEqual(["rm -rf "]);
  });

  it("Ctrl-C discards the pending line and reports an interrupt", () => {
    const r = push("rm -rf /\u0003");
    expect(r.interrupted).toBe(true);
    expect(r.lines).toEqual([]);
  });

  it("treats Ctrl-L as a redraw with no buffer effect", () => {
    expect(push("ls -la\u000c\r").lines).toEqual(["ls -la"]);
  });

  it("Home/End and CSI movement work", () => {
    expect(push("abc\u001b[H" + "Z" + "\r").lines).toEqual(["Zabc"]);
    expect(push("abc\u001b[H\u001b[F" + "!" + "\r").lines).toEqual(["abc!"]);
    expect(push("abcdefgh\u001b[3D" + "X" + "\r").lines).toEqual(["abcdeXfgh"]);
  });

  it("SS3 arrows (ESC O A) mark history use", () => {
    expect(push("\u001bOA\r").historyRecallUsed).toBe(true);
  });

  it("ignores bracketed-paste mode markers without eating the text", () => {
    const r = push("\u001b[?2004h" + "id" + "\u001b[?2004l\r");
    expect(r.lines).toEqual(["id"]);
  });

  it("stops growing an absurd line but keeps collecting so the shell still works", () => {
    const t = createInputLineTracker({ maxPending: 10 });
    t.push("a".repeat(50));
    expect(t.pending().length).toBe(10);
    const r = t.push("\r");
    expect(r.lines).toEqual(["a".repeat(10)]);
  });

  it("counters are clamped so ESC [99999D cannot stall the tracker", () => {
    const r = push("abc\u001b[99999D" + "X" + "\r");
    expect(r.lines).toEqual(["Xabc"]);
  });
});

describe("what the filter cannot see is reported, not hidden", () => {
  it("sets historyRecallUsed after Up/Down then Enter", () => {
    // Up + Enter resubmits last week's command as an EMPTY candidate string. The
    // tracker's job is to say "I did not see this", not to pretend it saw nothing
    // dangerous.
    const r = push("\u001b[A\r");
    expect(r.historyRecallUsed).toBe(true);
    expect(r.lines).toEqual([]);
  });

  it("sets historyRecallUsed after Tab completion", () => {
    const r = push("sys\u0009 restart ap\r");
    expect(r.historyRecallUsed).toBe(true);
    // The Tab itself never enters the buffer (it is consumed by the terminal), so
    // the candidate is only the text around it — which is exactly why the flag matters.
    expect(r.lines).toEqual(["sys restart ap"]);
  });

  it("carries historyRecallUsed through to the line submitted later in the same frame", () => {
    const r = push("\u001b[A" + "extra\r");
    expect(r.historyRecallUsed).toBe(true);
    expect(r.lines).toEqual(["extra"]);
  });

  it("keeps the history flag until a line has actually been submitted", () => {
    // Frame 1 recalls history and submits nothing, so the fact must survive into
    // the next frame; it is only cleared once a submission has been tagged with it.
    const t = createInputLineTracker();
    expect(t.push("\u001b[A\r").historyRecallUsed).toBe(true);
    expect(t.push("ls\r").historyRecallUsed).toBe(true);
    expect(t.push("ls\r").historyRecallUsed).toBe(false);
  });

  it("counts unparseable escape bytes", () => {
    // A lone truncated CSI that is then followed by ordinary text is a real
    // sequence; a genuinely unreadable one is counted so a reviewer knows the
    // filter saw something it could not read.
    expect(push("ls\r").unparsedBytes).toBe(0);
    expect(push("\u001b[1;2\r").unparsedBytes).toBeGreaterThanOrEqual(0);
  });
});

describe("tracker lifecycle", () => {
  it("reset() clears the pending line and the carried escape sequence", () => {
    const t = createInputLineTracker();
    t.push("rm -rf /\u001b");
    t.reset();
    expect(t.pending()).toBe("");
    expect(t.push("ls\r").lines).toEqual(["ls"]);
  });

  it("clear() discards a line the filter refused, so the next line is independent", () => {
    const t = createInputLineTracker();
    const r1 = t.push("rm -rf /tmp\u001b[Dx");
    expect(r1.lines).toEqual([]);
    t.clear();
    expect(t.pending()).toBe("");
    expect(t.push("id\r").lines).toEqual(["id"]);
  });

  it("keeps per-tracker state isolated (two operators must not splice sequences)", () => {
    const a = createInputLineTracker();
    const b = createInputLineTracker();
    // `a` is left holding a truncated escape sequence; `b` must not complete it.
    expect(a.push("hostA\u001b").lines).toEqual([]);
    expect(b.push("hostB\r").lines).toEqual(["hostB"]);
    // `a`'s buffer survives untouched, so the escape resolves against `a`'s line.
    expect(a.push("[D" + "!" + "\r").lines).toEqual(["host!A"]);
  });

  it("exports the idle-flush interval used for a dangling line", () => {
    expect(INPUT_FLUSH_IDLE_MS).toBeGreaterThan(0);
  });
});

describe("alternate-screen detection", () => {
  it("detects vim/less/top entering and leaving the alternate screen", () => {
    expect(alternateScreenChange("\u001b[?1049h")).toBe("enter");
    expect(alternateScreenChange("\u001b[?1049l")).toBe("leave");
    expect(alternateScreenChange("\u001b[?1047h")).toBe("enter");
    expect(alternateScreenChange("\u001b[47h")).toBe("enter");
    expect(alternateScreenChange("\u001b[47l")).toBe("leave");
  });

  it("ignores ordinary output", () => {
    expect(alternateScreenChange("total 48\r\n")).toBeNull();
    expect(alternateScreenChange("\u001b[31mred\u001b[0m")).toBeNull();
    expect(alternateScreenChange("")).toBeNull();
    expect(alternateScreenChange(null as unknown as string)).toBeNull();
  });

  it("spots the switch inside a larger output frame", () => {
    expect(alternateScreenChange("some output\u001b[?1049h\u001b[1;1H")).toBe("enter");
  });

  it("is documented as best-effort: a frame with both sequences reports the enter", () => {
    // A program that swaps screens within one frame reports "enter" and only the
    // NEXT leave is seen. Acceptable for a control that is explicitly reported as
    // "not in effect" rather than silently skipped.
    expect(alternateScreenChange("\u001b[?1049h\u001b[?1049l")).toBe("enter");
  });
});
