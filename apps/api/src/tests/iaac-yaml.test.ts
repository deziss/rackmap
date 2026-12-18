import { describe, it, expect } from "vitest";
import {
  parseRackmapText,
  stringifyRackmap,
  yamlEquals,
  YamlParseError,
  YAML_MAX_LINES,
  type YamlValue,
} from "../lib/rackmap-file.js";

/**
 * The hand-rolled YAML subset behind rackmap.yaml (T4-IaC).
 *
 * Two properties matter commercially and both are pinned exhaustively here:
 *  1. ROUND TRIP — parse(stringify(v)) equals v, and an exported file re-parses
 *     to exactly the same value, so `export | plan | apply` is a no-op and Git
 *     diffs of the file mean ONLY inventory changes.
 *  2. REFUSALS — everything outside the subset (anchors, multi-doc, tags,
 *     merges, block scalars, flow maps, dup keys, tabs…) fails LOUDLY with a
 *     line number, never silently mis-parses into a plausible document.
 */

const parse = (s: string): YamlValue => parseRackmapText(s, 1_000_000);
const refuse = (s: string): string => {
  try {
    parseRackmapText(s, 1_000_000);
  } catch (e) {
    if (e instanceof YamlParseError) return e.message;
    throw e;
  }
  throw new Error("expected a refusal, got acceptance");
};

describe("rackmap YAML: scalars", () => {
  it("parses plain scalars and the usual words", () => {
    expect(parse("a: hello")).toEqual({ a: "hello" });
    expect(parse("a: 42")).toEqual({ a: 42 });
    expect(parse("a: -3")).toEqual({ a: -3 });
    expect(parse("a: 1.5")).toEqual({ a: 1.5 });
    expect(parse("a: true")).toEqual({ a: true });
    expect(parse("a: false")).toEqual({ a: false });
    expect(parse("a: null")).toEqual({ a: null });
    expect(parse("a:")).toEqual({ a: null });
  });

  it("accepts 0x/0o numeric forms", () => {
    expect(parse("a: 0x1F")).toEqual({ a: 31 });
    expect(parse("a: 0o17")).toEqual({ a: 15 });
  });

  it("refuses ambiguous yes/no/on/off words but accepts quoted ones", () => {
    expect(refuse("a: yes")).toMatch(/ambiguous/);
    expect(refuse("a: off")).toMatch(/ambiguous/);
    expect(parse('a: "yes"')).toEqual({ a: "yes" });
    expect(parse("a: 'no'")).toEqual({ a: "no" });
    expect(parse("a: yesterday")).toEqual({ a: "yesterday" });
  });

  it("single quotes: doubled '' is an escape", () => {
    expect(parse("a: 'it''s here'")).toEqual({ a: "it's here" });
  });

  it("double quotes: standard escapes including \\u", () => {
    expect(parse('a: "tab\\there"')).toEqual({ a: "tab\there" });
    expect(parse('a: "caf\\u00e9"')).toEqual({ a: "café" });
    expect(parse('a: "quote \\""')).toEqual({ a: 'quote "' });
  });

  it("keeps values that contain # when quoted; strips real comments", () => {
    expect(parse('a: "rack #1"')).toEqual({ a: "rack #1" });
    expect(parse("a: 'x#y'")).toEqual({ a: "x#y" });
    expect(parse("a: 22 # ssh")).toEqual({ a: 22 });
    expect(parse("# whole line\na: 1")).toEqual({ a: 1 });
  });

  it("an unbalanced quote is an error at the right line", () => {
    expect(refuse("a: 1\nb: 'oops\nc: 2")).toMatch(/line 2.*unterminated single/);
    expect(refuse('a: "oops')).toMatch(/unterminated double/);
  });
});

describe("rackmap YAML: structure", () => {
  it("parses nested maps at any consistent indent width", () => {
    const doc = parse("a:\n   b:\n      c: 1\nd: 2");
    expect(doc).toEqual({ a: { b: { c: 1 } }, d: 2 });
  });

  it("indented sequences and same-indent-as-key sequences both work", () => {
    expect(parse("tags:\n  - a\n  - b")).toEqual({ tags: ["a", "b"] });
    expect(parse("tags:\n- a\n- b")).toEqual({ tags: ["a", "b"] });
  });

  it("sequence items may map inline after the dash", () => {
    expect(parse("servers:\n- name: a\n  ip: 1.2.3.4\n- name: b\n  ip: 5.6.7.8")).toEqual({
      servers: [
        { name: "a", ip: "1.2.3.4" },
        { name: "b", ip: "5.6.7.8" },
      ],
    });
  });

  it("a dash under a deeper key stays inside its item, not the sibling", () => {
    expect(parse("a:\n  x:\n  - 1\nb:\n  y:\n  - 2")).toEqual({ a: { x: [1] }, b: { y: [2] } });
  });

  it("nested sequences of mappings of scalars", () => {
    const doc = parse("w:\n- targets:\n  - s1\n  - s2\n  enabled: true");
    expect(doc).toEqual({ w: [{ targets: ["s1", "s2"], enabled: true }] });
  });

  it("flow sequences of scalars, quote-aware", () => {
    expect(parse('t: [web, "x, y", 3]')).toEqual({ t: ["web", "x, y", 3] });
    expect(parse("t: []")).toEqual({ t: [] });
    expect(parse("m: {}")).toEqual({ m: {} });
  });

  it("refuses nesting inside a flow sequence", () => {
    expect(refuse("t: [a: 1]")).toMatch(/flow|block style/);
  });

  it("keys may be quoted strings", () => {
    expect(parse('"quoted key": 1')).toEqual({ "quoted key": 1 });
  });

  it("an empty document is an empty map; leading blank lines are fine", () => {
    expect(parse("")).toEqual({});
    expect(parse("\n\n# just a comment\n")).toEqual({});
  });

  it("CRLF files parse identically to LF", () => {
    expect(parse("a: 1\r\nb:\r\n- 'x'\r\n")).toEqual({ a: 1, b: ["x"] });
  });

  it("misaligned keys inside one map are refused", () => {
    expect(refuse("a: 1\n  b: 2")).toMatch(/indent/);
  });

  it("content before top-level indent 0 is refused", () => {
    expect(refuse("  a: 1")).toMatch(/indentation 0/);
  });
});

describe("rackmap YAML: refusals of out-of-subset features", () => {
  it("anchors, aliases and tags", () => {
    expect(refuse("a: &anchor 1")).toMatch(/anchors/);
    expect(refuse("a: *alias")).toMatch(/anchors|alias/i);
    expect(refuse("a: !!str 1")).toMatch(/tags|anchors/i);
  });

  it("merge keys and complex keys", () => {
    expect(refuse("a:\n  <<: 1")).toMatch(/merge/);
    expect(refuse("? complex\n: 1")).toMatch(/complex keys/);
  });

  it("multiple documents", () => {
    expect(refuse("---\na: 1")).toMatch(/multiple documents/);
    expect(refuse("a: 1\n...\n---\nb: 2")).toMatch(/multiple documents/);
  });

  it("block scalars (| and >)", () => {
    expect(refuse("a: |\n  literal")).toMatch(/block scalars/);
    expect(refuse("a: >\n  folded")).toMatch(/block scalars/);
  });

  it("flow mappings as values are refused (except the empty one)", () => {
    expect(refuse("a: {b: 1}")).toMatch(/flow/);
    expect(parse("a: {}")).toEqual({ a: {} });
  });

  it("duplicate keys in one mapping", () => {
    expect(refuse("a: 1\na: 2")).toMatch(/duplicate key "a"/);
  });

  it("tabs in indentation", () => {
    expect(refuse("a:\n\tb: 1")).toMatch(/tabs/);
  });

  it("NUL bytes", () => {
    expect(refuse("a: 1\u0000b: 2")).toMatch(/NUL|null byte/i);
  });

  it("size caps: bytes (caller supplied) and lines (module cap)", () => {
    expect(() => parseRackmapText("a: " + "x".repeat(1500), 1000)).toThrow(/bytes|too large|cap/i);
    const big = "a: 1\n".repeat(YAML_MAX_LINES + 10);
    expect(() => parse(big)).toThrow(/lines/);
  });

  it("depth is capped", () => {
    let doc = "1";
    for (let i = 0; i < 15; i++) doc = `a:\n${doc.split("\n").map((l) => `  ${l}`).join("\n")}`;
    expect(() => parse(doc)).toThrow(/levels deep/);
  });
});

describe("rackmap YAML: serializer + round trip", () => {
  const v = (s: string) => parse(s);

  it("stringify is deterministic: identical value -> identical bytes", () => {
    const a = stringifyRackmap(v("b: 1\na:\n- y: 2\n  x: 3"));
    const b = stringifyRackmap(v("b: 1\na:\n- y: 2\n  x: 3"));
    expect(a).toBe(b);
  });

  it("insertion order survives (export field order = file field order)", () => {
    expect(stringifyRackmap(v("z: 1\na: 2"))).toBe("z: 1\na: 2\n");
  });

  it("round-trips a realistic document through parse->stringify->parse", () => {
    const doc = v(`
version: 1
tags:
- name: prod
  color: "#ff0000"
servers:
- hostname: web-01.example.com
  ip: 10.0.0.5
  sshPort: 2222
  tags: [prod]
  remark: "has a # hash and a 'quote' inside"
  credential: "vault:ssh/web-01"
  rackUnitStart: 3
  gpuCount: 0
maintenanceWindows:
- name: win
  startsAt: "2026-03-01T02:00:00.000Z"
  targets: [a, b]
`);
    const text = stringifyRackmap(doc);
    expect(yamlEquals(doc, parse(text))).toBe(true);
    expect(stringifyRackmap(parse(text))).toBe(text);
  });

  it("quotes only what needs quoting", () => {
    const out = stringifyRackmap({
      plain: "hello", lead: "#hash", colon: "a: b", num: "10.0", yes: "yes", empty: "", spaces: "x ",
    });
    expect(out).toContain("plain: hello");
    expect(out).toContain('lead: "#hash"');
    expect(out).toContain('"a: b"');
    expect(out).toContain('num: "10.0"');
    expect(out).toContain('yes: "yes"');
    expect(out).toContain('empty: ""');
    expect(out).toContain('"x "');
    // and it round-trips bit for bit
    expect(yamlEquals(parse(out), {
      plain: "hello", lead: "#hash", colon: "a: b", num: "10.0", yes: "yes", empty: "", spaces: "x ",
    })).toBe(true);
  });

  it("scalar lists emit inline, mapping lists block-style", () => {
    const out = stringifyRackmap({ tags: ["a", "b"], items: [{ n: 1 }, { n: 2 }] });
    expect(out).toBe("tags: [a, b]\nitems:\n  - n: 1\n  - n: 2\n");
    expect(yamlEquals(parse(out), { tags: ["a", "b"], items: [{ n: 1 }, { n: 2 }] })).toBe(true);
  });

  it("empty list emits inline [] (a declaration, not noise)", () => {
    expect(stringifyRackmap({ tags: [] })).toBe("tags: []\n");
  });

  it("nested empty maps emit {}", () => {
    expect(stringifyRackmap({ a: { b: {} } })).toBe("a:\n  b: {}\n");
    expect(yamlEquals(parse(stringifyRackmap({ a: { b: {} } })), { a: { b: {} } })).toBe(true);
  });
});

describe("rackmap YAML: yamlEquals", () => {
  it("structural equality, order-sensitive for lists, insensitive-irrelevant for maps it compares by key sets", () => {
    expect(yamlEquals({ a: 1, b: [1, 2] }, { b: [1, 2], a: 1 })).toBe(true);
    expect(yamlEquals([1, 2], [2, 1])).toBe(false);
    expect(yamlEquals({ a: 1 }, { a: 1, b: null })).toBe(false);
    expect(yamlEquals(null, null)).toBe(true);
    expect(yamlEquals("1", 1)).toBe(false);
  });
});
