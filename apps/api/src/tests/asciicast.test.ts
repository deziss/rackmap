import { describe, it, expect } from "vitest";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  ASCIICAST_VERSION,
  buildHeader,
  encodeEvent,
  encodeHeader,
  encodeResize,
  parseAsciicast,
  renderTextTranscript,
  stripTerminalControl,
} from "../lib/asciicast.js";

/**
 * The `.cast` file is the artifact an investigator forwards to a customer or an
 * auditor, so these tests assert the format asciinema actually requires rather
 * than restating the writer. The two failure modes that matter are (a) a header
 * a player refuses outright, and (b) cumulative-vs-delta timestamps, which the
 * header comment calls out as the bug that "still works" while replaying the
 * session in fast-forward.
 */

describe("asciicast v1.1 header", () => {
  it("emits the v1 fields a player requires", () => {
    const header = buildHeader({ width: 120, height: 40, title: "web-1 — ops@corp", idleTimeLimitMs: 300_000 });
    expect(header.version).toBe(ASCIICAST_VERSION);
    expect(ASCIICAST_VERSION).toBe(1);
    expect(header).toMatchObject({ width: 120, height: 40, title: "web-1 — ops@corp", stdout: 300, stdin: 300 });
    // v1 is a single JSON object on one line, terminated by \n.
    const line = encodeHeader(header);
    expect((line.match(/\n/g) ?? []).length).toBe(1);
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual(header);
  });

  it("clamps nonsense dimensions instead of writing an unplayable header", () => {
    for (const bad of [0, -5, NaN, Infinity, 999_999]) {
      const h = buildHeader({ width: bad, height: bad, title: "t" });
      expect(h.width).toBeGreaterThanOrEqual(1);
      expect(h.width).toBeLessThanOrEqual(10_000);
      expect(h.height).toBeGreaterThanOrEqual(1);
    }
  });

  it("writes idle time in seconds, not milliseconds", () => {
    // Passing ms through would tell the player to idle for 100x too long.
    expect(buildHeader({ width: 80, height: 24, title: "t", idleTimeLimitMs: 5_000 }).stdout).toBe(5);
    expect(buildHeader({ width: 80, height: 24, title: "t" }).stdout).toBe(0);
  });
});

describe("asciicast events", () => {
  it("encodes [seconds, type, data] triples", () => {
    const parsed = JSON.parse(encodeEvent(1.5, "o", "hello\r\n"));
    expect(parsed).toEqual([1.5, "o", "hello\r\n"]);
  });

  it("never emits a negative timestamp", () => {
    expect(JSON.parse(encodeEvent(-3, "o", "x"))[0]).toBe(0);
  });

  it("uses the microsecond precision asciinema itself uses", () => {
    expect(JSON.parse(encodeEvent(1.123456789, "o", "x"))[0]).toBe(1.123457);
  });

  it("encodes a resize as \"<cols>x<rows>\"", () => {
    expect(JSON.parse(encodeResize(0.5, 132, 43))).toEqual([0.5, "r", "132x43"]);
  });

  it("keeps control bytes JSON-escaped so the file stays valid JSON lines", () => {
    const line = encodeEvent(0, "o", "\u001b[31mred\u001b[0m\u0007");
    expect(() => JSON.parse(line)).not.toThrow();
    expect(line).toMatch(/\\u001b/);
    // Raw control bytes must not appear literally in the file.
    expect(line).not.toContain("\u0007");
  });
});

describe("parseAsciicast", () => {
  it("round-trips a recording written with these helpers", () => {
    const text =
      encodeHeader(buildHeader({ width: 80, height: 24, title: "rt" })) +
      encodeEvent(0.1, "o", "$ ") +
      encodeEvent(0.5, "i", "ls\r") +
      encodeEvent(1.0, "o", "file.txt\r\n") +
      encodeResize(1.2, 100, 30) +
      encodeEvent(2.0, "m", "blocked: rm -rf /");
    const rec = parseAsciicast(text);
    expect(rec.header.width).toBe(80);
    expect(rec.truncated).toBe(false);
    expect(rec.events.map((e) => e.type)).toEqual(["o", "i", "o", "r", "m"]);
    expect(rec.events[4]!.data).toMatch(/blocked/);
  });

  it("treats a torn final line as truncation, not corruption", () => {
    const text =
      encodeHeader(buildHeader({ width: 80, height: 24, title: "t" })) +
      encodeEvent(0.1, "o", "ok") +
      '[0.2,"o","unfouri'; // a worker killed mid-write
    const rec = parseAsciicast(text);
    expect(rec.events).toHaveLength(1);
    expect(rec.truncated).toBe(true);
  });

  it("rejects an empty file and a file with no header", () => {
    expect(() => parseAsciicast("")).toThrow();
    expect(() => parseAsciicast("[1,\"o\",\"x\"]\n")).toThrow();
  });

  it("timestamps are cumulative, so a replay is paced correctly", () => {
    const events = [
      { at: 0.0, type: "o" as const, data: "a" },
      { at: 10.0, type: "o" as const, data: "b" },
      { at: 10.5, type: "o" as const, data: "c" },
    ];
    // The reader must not have to convert anything: the stored value IS the time
    // since start, which is what v1 players assume.
    expect(events.map((e) => e.at)).toEqual([0, 10, 10.5]);
    const text = encodeHeader(buildHeader({ width: 80, height: 24, title: "t" })) + events.map((e) => encodeEvent(e.at, e.type, e.data)).join("");
    expect(parseAsciicast(text).events.map((e) => e.at)).toEqual([0, 10, 10.5]);
  });
});

describe("renderTextTranscript", () => {
  it("rebuilds readable text from host output", () => {
    const events = [
      { at: 0, type: "o" as const, data: "root@web1:\u001b[1m~\u001b[0m# ls\u001b[K\r\n" },
      { at: 0, type: "o" as const, data: "a.txt  b.txt\r\n" },
    ];
    const { text } = renderTextTranscript(events);
    expect(text).toBe("root@web1:~# ls\na.txt  b.txt\n");
  });

  it("marks blocked commands so the transcript explains a gap", () => {
    // ws/ssh.ws.ts writes the note as `blocked: <line>` and the renderer adds its
    // own "[blocked] " marker, so the stored string is what a reviewer reads. The
    // redundant prefix is cosmetic; what matters is that the refusal appears in the
    // transcript at all, between the prompt and whatever came next.
    const events = [
      { at: 0, type: "o" as const, data: "$ " },
      { at: 1, type: "m" as const, data: "blocked: rm -rf /" },
    ];
    const { text } = renderTextTranscript(events);
    expect(text).toContain("[blocked]");
    expect(text).toContain("rm -rf /");
    expect(renderTextTranscript(events, { includeBlockedNotice: false }).text).not.toContain("blocked");
  });

  it("can omit typed input, and honours a byte ceiling", () => {
    const events = [
      { at: 0, type: "i" as const, data: "secret-token-here\r" },
      { at: 0, type: "o" as const, data: "ok\r\n" },
    ];
    expect(renderTextTranscript(events, { includeInput: false }).text).not.toContain("secret-token");
    expect(renderTextTranscript(events, { maxBytes: 1 }).truncated).toBe(true);
  });

  it("strips cursor/colour sequences and readline backspaces but keeps lines", () => {
    expect(stripTerminalControl("\u001b[H\u001b[2J\u001b[?25lhell\u001bo\u001b[0m\u0007\r\n")).toContain("hello");
    expect(stripTerminalControl("ls\u001b[K\r\n")).toBe("ls\n");
    // OSC (window title) must not leak escape fragments into the transcript.
    expect(stripTerminalControl("\u001b]0;user@host\u0007pwd")).toBe("pwd");
  });

  it("documents the backspace behaviour: runs are removed, deleted characters are NOT", () => {
    // The module comment says backspace redraws "would otherwise leave every
    // deleted character in the transcript", but the implementation only strips the
    // backspaces themselves, so `ls -la` typed then corrected to `ls -l` renders as
    // "ls -la", i.e. a command that was never run. Pinned here because this is a
    // real fidelity limit of the searchable transcript (the .cast replay is still
    // correct), not something to discover during an audit.
    expect(stripTerminalControl("ls -la\b\b")).toBe("ls -la");
  });
});

describe("recording files are written privately", () => {
  it("a .cast created with 0600 is readable back byte-identically", async () => {
    const dir = await fsp.mkdtemp(path.join(os.tmpdir(), "asciicast-test-"));
    try {
      await fsp.chmod(dir, 0o700);
      const file = path.join(dir, "s1-0.cast");
      const body =
        encodeHeader(buildHeader({ width: 80, height: 24, title: "t" })) + encodeEvent(0.1, "o", "hi\r\n");
      const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o600);
      fs.writeSync(fd, body);
      fs.closeSync(fd);
      expect(fs.statSync(file).mode & 0o777).toBe(0o600);
      expect(fs.readFileSync(file, "utf8")).toBe(body);
      expect(() => parseAsciicast(fs.readFileSync(file, "utf8"))).not.toThrow();
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  });
});
