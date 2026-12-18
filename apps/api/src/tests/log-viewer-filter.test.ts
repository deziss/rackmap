import { describe, expect, it } from "vitest";
import { literalizeFilter } from "../services/log-viewer.service.js";

/**
 * The keyword box is advertised as a literal search. A user typing
 * "Failed password (" must get grep/journalctl to look for THAT string, not a
 * broken regex that aborts the query and renders as "no entries" — the worst
 * possible failure for a forensic log viewer (a whole class of events silently
 * disappears from the evidence view).
 */
describe("literalizeFilter", () => {
  it("escapes PCRE metacharacters for journalctl --grep", () => {
    expect(literalizeFilter("Failed password (", "pcre")).toBe("Failed password \\(");
    expect(literalizeFilter("pid=1234 (nginx.service):", "pcre")).toBe("pid=1234 \\(nginx\\.service\\):");
  });

  it("escapes BRE metacharacters for grep -i", () => {
    expect(literalizeFilter("oom-killer [", "bre")).toBe("oom-killer \\[");
    expect(literalizeFilter("a.b*c", "bre")).toBe("a\\.b\\*c");
  });

  it("leaves ordinary search text untouched (both engines)", () => {
    for (const engine of ["pcre", "bre"] as const) {
      expect(literalizeFilter("Accepted publickey for root", engine)).toBe("Accepted publickey for root");
    }
  });

  it("escapes the backslash itself so it cannot smuggle an escape sequence", () => {
    expect(literalizeFilter("a\\db", "pcre")).toBe("a\\\\db");
    expect(literalizeFilter("a\\db", "bre")).toBe("a\\\\db");
  });

  it("produces a pattern that actually matches the literal text", () => {
    const literal = "trailing-dot. [bracket] (paren) $dollar ^caret *star";
    const line = `log line: trailing-dot. [bracket] (paren) $dollar ^caret *star`;
    expect(line).toMatch(new RegExp(literalizeFilter(literal, "pcre")));
  });
});
