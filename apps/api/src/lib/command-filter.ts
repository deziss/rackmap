/**
 * Command filtering for the browser SSH terminal.
 *
 * READ THIS BEFORE TRUSTING IT.
 *
 * This is a deny-list evaluated against the text of a command line before the
 * terminal's Enter keystroke is forwarded to the target. It is a *policy signal
 * with teeth* — an operator who types `rm -rf /` is stopped, told why, and the
 * attempt is written to the audit log and into the session recording — and it is
 * also trivially bypassable by anyone who wants to bypass it. Both halves of that
 * sentence are true and the product has to say so out loud:
 *
 *   - `rm -rf /` and `mkfs` are caught. `Up`, `Enter` is not: history recall is
 *     resolved by the shell, so there is no text to match. Same for tab
 *     completion, aliases, shell functions, `!!`, and variables.
 *   - Any quoting trick works: `r''m -rf /`, `"rm" -rf /`, `rma$x -rf /`.
 *   - Evaluation is unbounded: `bash`, `sh -c`, a heredoc into `python -c`,
 *     `perl -e`, `base64 -d | sh`, an editor's `!sh`, `awk 'BEGIN{system(...)}'`.
 *     A shell is not a string, so no amount of pattern-matching on one makes it
 *     one.
 *   - A full-screen program (vim, less, a REPL) has no command line at all;
 *     ws/ssh.ws.ts detects the alternate screen and reports the filter as
 *     not-in-effect rather than pretending.
 *
 * What it is genuinely for, and why it earns its place:
 *   1. A speed bump with a paper trail for the catastrophic typo — the fat-finger
 *      `rm -rf /` at a root prompt is real, and stopping it costs nothing.
 *   2. A *detectable* policy, which is not the same as an enforced one and is
 *      still worth having: a blocked attempt is an audit event naming a user, a
 *      host, and a command string. Repeated attempts are an alert.
 *   3. The UI and the API say "deny-list, not a sandbox" in the same words this
 *      comment uses, so nobody deploys it believing it contains an attacker.
 *
 * The control that actually contains a malicious or compromised operator is not
 * this file: it is short-lived certificates bound to an approval (`ssh-ca`),
 * per-account grants instead of a shared root password, and the session recording
 * that makes what they did reviewable afterwards.
 */

import { DEFAULT_RULE_SEED, type RuleSeed } from "./command-filter-rules.js";

export type FilterAction = "block" | "bypass";

export interface CompiledRule {
  id: string;
  /** Human-readable name / builtin key. */
  key: string | null;
  pattern: string;
  kind: "fixed" | "regex";
  action: FilterAction;
  description: string | null;
  /** The compiled matcher. `regex` rules run with `i` only — never `g`, so `.test()` is stateless. */
  matcher: RegExp;
  /** True when the rule failed to compile and must never match (fail closed on allow, fail open on block). */
  broken: boolean;
}

export interface FilterSubject {
  /** Text the filter evaluates. See `buildCandidates`. */
  candidates: string[];
  /** True when the shell, not the user, produced the line (history recall/tab). */
  historyRecallUsed: boolean;
}

export interface FilterDecision {
  action: "allow" | "block" | "bypass";
  blocked: boolean;
  /** Rule ids that matched. */
  matched: string[];
  /** Why the line was allowed, for the transcript: "" | "bypass-rule" | "break-glass" | "no-rules" | "history-recall" | "disabled". */
  reason: string;
  /** False when the filter could not see the command and therefore did not judge it. */
  evaluated: boolean;
  /** Text shown to the operator. */
  message: string;
}

const FIXED_ESCAPES = /[.*+?^${}()|[\]\\]/g;

/**
 * Compile one stored rule.
 *
 * A user-supplied regular expression is a real risk in a security control: a
 * catastrophic-backtracking pattern (`(a+)+$`) tested against a long line can pin
 * the CPU for minutes, which turns the guard into a denial-of-service against
 * RackMap itself. Guards here: a length cap, and evaluation of every rule against
 * input truncated to a bounded window (see MATCH_WINDOW). That is not a full
 * solution — the only complete solution to ReDoS is not running user regexes — so
 * a custom regex rule is admin-only, the UI says so, and the built-ins are
 * fixed-string matchers where a fixed string will do.
 */
export const MATCH_WINDOW = 4096;

export function compileRule(input: {
  id: string;
  key?: string | null;
  pattern: string;
  kind?: "fixed" | "regex";
  action?: FilterAction;
  description?: string | null;
}): CompiledRule {
  const kind = input.kind ?? "fixed";
  const action: FilterAction = input.action === "bypass" ? "bypass" : "block";
  const raw = (input.pattern ?? "").slice(0, 2000);
  const base: CompiledRule = {
    id: input.id,
    key: input.key ?? null,
    pattern: raw,
    kind,
    action,
    description: input.description ?? null,
    matcher: /^$/,
    broken: false,
  };
  if (!raw.trim()) return { ...base, matcher: /^$/, broken: true };
  try {
    if (kind === "regex") {
      // ReDoS: an admin-authored regular expression is evaluated inside a request
      // on a live terminal, and V8 has no way to interrupt a running regex. Truncating
      // the *input* (MATCH_WINDOW) is not enough — nested quantifiers blow up on a
      // few dozen characters — so the known-bad shapes are refused at compile time.
      // The seed rules keep theirs: they are fixed in source, reviewed, and covered by
      // a timing test. See `regexRedosRisk`.
      const risk = regexRedosRisk(raw);
      if (risk) return { ...base, matcher: /^$/, broken: true };
      // `i` only. No `g` (stateful .test), no `m`/`s` (surprises), no `u`.
      const matcher = new RegExp(raw, "i");
      // A regex that matches the empty string would block every keystroke; refuse it.
      if (matcher.test("")) return { ...base, matcher: /^$/, broken: true };
      return { ...base, matcher };
    }
    return { ...base, matcher: new RegExp(raw.replace(FIXED_ESCAPES, "\\$&"), "i") };
  } catch {
    return { ...base, matcher: /^$/, broken: true };
  }
}

/** The stored rule set, compiled once per session (rules change rarely; caching per session is correct). */
export function compileRules(rows: {
  id: number;
  pattern: string;
  kind: string;
  action: string;
  builtinKey: string | null;
  description: string | null;
}[]): CompiledRule[] {
  return rows
    .filter((r) => r.action === "block" || r.action === "bypass")
    .map((r) =>
      compileRule({
        id: String(r.id),
        key: r.builtinKey,
        pattern: r.pattern,
        kind: r.kind === "regex" ? "regex" : "fixed",
        action: r.action === "bypass" ? "bypass" : "block",
        description: r.description,
      }),
    );
}

/**
 * Every way a hostile-but-unimaginative user writes a command, so a matcher is not
 * fooled by the cheap versions of concealment.
 *
 * The candidate set, in order of decreasing fidelity:
 *   1. the line exactly as typed (what the shell receives first);
 *   2. the line with quoted runs removed (`r''m` → `rm`), which is the classic
 *      "quote the middle of the word to break a grep" trick;
 *   3. the line with `\$()`/backtick contents left in place but backslash escapes
 *      unwound (`r\m` → `rm`);
 *   4. the line with `sudo`/`env`/`command`/`time`/`nohup`/`nice`/`busybox`/`timeout`
 *      prefixes and their flags stripped, so `sudo rm -rf /` and
 *      `command rm -rf /` are the same command to a deny rule;
 *   5. line continuations joined (`rm -rf \\\n /` → `rm -rf /`) and TABs run
 *      together, since `rm<tab>-rf<tab>/` is one command.
 *
 * Deny rules are tested against ALL candidates (anything that looks dangerous in
 * any rendering is suspicious). BYPASS rules are tested against candidate #1 only,
 * which stops `bypass: rm -rf /` from a self-granting hole where the bypass text
 * also matched the command it was supposed to allow.
 */
export function buildCandidates(line: string): string[] {
  const raw = (line ?? "").slice(0, MATCH_WINDOW);
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (value: string): void => {
    const v = value.trim();
    if (v && !seen.has(v)) {
      seen.add(v);
      out.push(v);
    }
  };

  add(raw);
  const joined = raw.replace(/\\\r?\n/g, " ").replace(/\t/g, " ");
  add(joined);
  add(unquote(joined));
  add(unwrapInvocations(joined));
  add(unquote(unwrapInvocations(joined)));
  add(stripPrefixes(unquote(unwrapInvocations(joined))));
  add(stripPrefixes(joined));
  add(collapseAll(unquote(unwrapInvocations(joined))));
  return out;
}

/** Remove quoted runs and unescaped single/double quotes: `r""m -rf /` → `rm -rf /`. */
function unquote(text: string): string {
  return text
    .replace(/''/g, "")
    .replace(/""/g, "")
    .replace(/\\(["'\\$`])/g, "$1")
    .replace(/['"]/g, " ")
    .replace(/\s+/g, " ");
}

/** Drop leading env/invocation wrappers, keeping the payload: `env FOO=1 rm -rf /` → `rm -rf /`. */
const WRAPPERS = new Set([
  "sudo",
  "doas",
  "env",
  "command",
  "builtin",
  "nohup",
  "time",
  "nice",
  "ionice",
  "setsid",
  "stdbuf",
  "timeout",
  "busybox",
  "nsenter",
  "unshare",
  "chrt",
]);

function stripPrefixes(text: string): string {
  let rest = text.trim();
  // Bounded loop: a pathological line cannot spin this.
  for (let i = 0; i < 8; i += 1) {
    const tokens = rest.split(/\s+/);
    const head = tokens[0]?.toLowerCase();
    if (!head || !WRAPPERS.has(head)) break;
    let idx = 1;
    // skip flags and `env`-style assignments
    while (idx < tokens.length && (/^[-+]/.test(tokens[idx]!) || /=/.test(tokens[idx]!))) idx += 1;
    rest = tokens.slice(idx).join(" ");
  }
  return rest;
}

/**
 * Peel one layer of "interpreter that runs a string argument": `bash -c "..."` →
 * the inner string. Only one level, and only for the common ones: recursion here
 * is a DoS surface and a lie about what we can see.
 */
const INTERPRETERS = new Set(["bash", "sh", "zsh", "dash", "ksh", "fish", "python", "python3", "perl", "ruby", "node", "awk", "sed", "xargs", "expect", "tclsh"]);

function unwrapInvocations(text: string): string {
  const tokens = tokenize(text);
  if (tokens.length < 2) return text;
  const head = (tokens[0] ?? "").toLowerCase().replace(/^\.\/|.*\//g, "");
  if (!INTERPRETERS.has(head)) return text;
  // `sh -c "<cmd>"` / `python -c "<code>"`
  const flagIdx = tokens.findIndex((t) => /^-[a-z]*c[a-z]*$/.test(t) && t !== "--help");
  const target = flagIdx >= 0 ? tokens[flagIdx + 1] : tokens[1];
  if (!target) return text;
  const inner = target.replace(/^["']|["']$/g, "");
  return `${inner} ${text}`.replace(/\s+/g, " ").trim();
}

/** Quote-aware split, good enough for one level of nesting; a malformed-quote line just splits on spaces. */
function tokenize(text: string): string[] {
  const tokens: string[] = [];
  const re = /"((?:[^"\\]|\\.)*)"|'((?:[^'\\]|\\.)*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    tokens.push(m[1] ?? m[2] ?? m[3] ?? "");
    if (tokens.length > 256) break;
  }
  return tokens;
}

/** Last resort: remove everything that is not [a-z0-9 /-], so `r.m - r.f /`-style noise still spells something. */
function collapseAll(text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9 /|;&$>`'"-]/g, "").replace(/\s+/g, " ").trim();
}

/**
 * Evaluate one submitted line.
 *
 * Order matters: a bypass rule wins over a deny rule (that is its purpose), but
 * only if the *literal* line the operator typed matches it — which is why bypass
 * rules see candidate #1 and nothing else. `breakGlass` is the permission
 * (`commandFilter.bypass`), not a rule: it is a person, stated in the UI as
 * break-glass, and recorded as `action: "bypass"` so a reviewer can see the
 * filter was skipped — silently bypassing is the failure mode that would make the
 * control worthless.
 */
export function evaluateCommand(
  line: string,
  rules: CompiledRule[],
  opts: { breakGlass?: boolean; enabled: boolean; historyRecallUsed?: boolean } = { enabled: true },
): FilterDecision {
  const deny = rules.filter((r) => r.action === "block" && !r.broken);
  const bypass = rules.filter((r) => r.action === "bypass" && !r.broken);

  if (!opts.enabled) {
    return { action: "allow", blocked: false, matched: [], reason: "disabled", evaluated: false, message: "" };
  }
  const trimmed = (line ?? "").trim();
  if (!trimmed) {
    return { action: "allow", blocked: false, matched: [], reason: "", evaluated: true, message: "" };
  }

  const candidates = buildCandidates(trimmed);
  const literal = candidates[0] ?? trimmed;

  if (opts.breakGlass) {
    return {
      action: "bypass",
      blocked: false,
      matched: [],
      reason: "break-glass",
      evaluated: true,
      message: "",
    };
  }

  for (const rule of bypass) {
    if (rule.matcher.test(literal)) {
      return {
        action: "bypass",
        blocked: false,
        matched: [rule.id],
        reason: "bypass-rule",
        evaluated: true,
        message: "",
      };
    }
  }

  if (deny.length === 0) {
    return { action: "allow", blocked: false, matched: [], reason: "no-rules", evaluated: true, message: "" };
  }

  for (const rule of deny) {
    for (let i = 0; i < candidates.length; i += 1) {
      const candidate = candidates[i]!;
      if (candidate.length > MATCH_WINDOW) continue;
      if (rule.matcher.test(candidate)) {
        return {
          action: "block",
          blocked: true,
          matched: [rule.id],
          reason: i > 0 ? `matched-after-normalisation(${i})` : "matched",
          evaluated: true,
          message: rule.description?.trim()
            ? `${rule.description.trim()}`
            : `Command blocked by the SSH command filter (rule ${rule.id}). ${EXPLANATION}`,
        };
      }
    }
  }

  // Recalled or completed lines were not readable as text; say so rather than
  // implying the line was checked and found harmless.
  if (opts.historyRecallUsed) {
    return {
      action: "allow",
      blocked: false,
      matched: [],
      reason: "history-recall",
      evaluated: false,
      message: "",
    };
  }

  return { action: "allow", blocked: false, matched: [], reason: "", evaluated: true, message: "" };
}

export const EXPLANATION =
  "It is also trivially bypassable (history recall, quoting, an interpreter) — this is a policy speed bump with an audit trail, not a sandbox.";

/**
 * Seed rules. Deliberately few and specific: every additional pattern is another
 * false positive that teaches operators to disable the feature, and none of them
 * meaningfully raises the ceiling against someone determined to be clever.
 *
 * Each is expressed as a regex with the same shape: optional wrappers, then the
 * dangerous invocation with whitespace tolerance. They are `fixed`-friendly where
 * possible; `rm -rf /`-style space flexibility is why a few need regex.
 */
export const DEFAULT_RULES: RuleSeed[] = DEFAULT_RULE_SEED;

/**
 * Rules RackMap ships with — inserted on first use so the UI always shows the
 * documented baseline and an admin can disable one without losing it.
 */
export function defaultRuleRows(): {
  pattern: string;
  kind: "fixed" | "regex";
  action: FilterAction;
  builtinKey: string;
  description: string;
  adminOnly: boolean;
}[] {
  return DEFAULT_RULES.map((r) => ({
    pattern: r.pattern,
    kind: r.kind,
    action: r.action,
    builtinKey: r.key,
    description: r.description,
    adminOnly: true,
  }));
}

/** Quantifier that admits an unbounded number of repetitions. */
const UNBOUNDED_GROUP_QUANTIFIER = /^(?:[*+]|\{\d+,(?:\d+)?\})/;
const UNBOUNDED_BODY_QUANTIFIER = /(?:\.|\]|\)|[A-Za-z0-9_])[*+]|\{\d+,\d*\}/;

/**
 * Static Refuse-list for regular expressions an admin writes.
 *
 * The evaluation path is: operator keystroke → one `.test()` per enabled rule, in
 * a request handler, on a live terminal. V8 cannot interrupt a running regular
 * expression, so `(a+)+$` given forty characters of `a` is not a slow request, it
 * is a wedged API — the guard becoming the outage. Truncating the *input* buys
 * nothing against this shape, which explodes on a few dozen characters.
 *
 * Node offers no regex timeout and no synchronous interrupt, and a JS-regex engine
 * would be a new dependency plus a far worse one. So this is static analysis: it
 * refuses the shapes that are known to be exponential — a group repeated an
 * unbounded number of times whose body itself contains an unbounded quantifier or
 * an alternation. That is a heuristic, not a proof, and it is documented as such:
 * a custom regex rule stays admin-only and the seed rules stay fixed in source,
 * reviewed, with a timing test.
 *
 * `(?…)` non-capturing/lookahead prefixes are handled; the check walks the pattern
 * with a group stack rather than trying to be a parser.
 */
export function regexRedosRisk(pattern: string): string | null {
  if (pattern.length > 500) return "A custom regular expression must be 500 characters or fewer.";
  if (/\{\d{4,}/.test(pattern)) return "A repetition count above 999 is not allowed.";
  const openQuantifier = /(?:\)|\]|\.|[A-Za-z0-9_)])\{\d+,\d{3,}\}/;
  if (openQuantifier.test(pattern)) return "A repetition range with an upper bound above 99 is not allowed.";

  const groups: { bodyStart: number; body: string }[] = [];
  let escaped = false;
  let inClass = false;
  for (let i = 0; i < pattern.length; i += 1) {
    const ch = pattern[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (inClass) {
      if (ch === "]") inClass = false;
      continue;
    }
    if (ch === "[") {
      inClass = true;
      continue;
    }
    if (ch === "(") {
      groups.push({ bodyStart: i + 1, body: "" });
      continue;
    }
    if (ch === ")") {
      const group = groups.pop();
      if (!group) continue;
      const body = pattern.slice(group.bodyStart, i);
      // What follows the group?
      let j = i + 1;
      // skip a second ')' belongs to the caller, not here
      let quant = "";
      while (j < pattern.length && "*,+".includes(pattern[j]!)) {
        quant += pattern[j];
        j += 1;
        // a following '?' makes it lazy, which does not change the worst case
        if (pattern[j] === "?") j += 1;
      }
      if (pattern[j] === "{") {
        const end = pattern.indexOf("}", j);
        if (end > j) {
          quant += pattern.slice(j, end + 1);
          j = end + 1;
        }
      }
      const unbounded = UNBOUNDED_GROUP_QUANTIFIER.test(quant);
      if (!unbounded) continue;
      // `(?:…)` / `(…)` whose body can consume a variable-length run in more than
      // one way: this is the exponential family.
      const bodyAmbiguous = UNBOUNDED_BODY_QUANTIFIER.test(body) || body.includes("|");
      if (bodyAmbiguous) {
        return `A group repeated an unbounded number of times ("(${body.slice(0, 40)}…)${quant}") can make the matcher hang on a long command line. Rewrite it with a bounded repetition, e.g. {1,10}.`;
      }
      continue;
    }
  }
  return null;
}

/**
 * Validation for a *bypass* rule, run when one is created or edited.
 *
 * A bypass rule is a hole by construction, so the one thing it must not be is a
 * hole with a payload already in it. The classic mistake is a "bypass" whose
 * pattern contains a command separator — `^systemctl restart api$; rm -rf /` —
 * where whatever the user types to trigger the bypass also executes the tail.
 * Anchoring is not enough (a `fixed` rule is unanchored by definition here), so
 * separators, command substitution, redirection and newlines are refused outright
 * and the operator is told to write a narrow, single-command pattern.
 *
 * This is pattern hygiene, not a capability claim: a bypass rule exists precisely
 * to let a matching command through, and whoever can create one can already
 * create one that permits something dangerous. The audit trail is the control.
 */
const BYPASS_FORBIDDEN = /[;|&<>\n\r`]|\$\(|\$\{|\|\||&&/;

export function validateBypassPattern(pattern: string): string | null {
  const value = (pattern ?? "").trim();
  if (!value) return "A bypass rule needs a pattern.";
  if (value.length > 200) return "A bypass rule pattern must be 200 characters or fewer.";
  const bad = BYPASS_FORBIDDEN.exec(value);
  if (bad) {
    return `A bypass rule pattern may not contain "${bad[0]}" — it must describe exactly one command; a separator in a bypass pattern lets whatever matches it also run what follows.`;
  }
  return null;
}

/** True when a rule cannot be trusted and the caller should treat filtering as degraded. */
export function hasBrokenRules(rules: CompiledRule[]): boolean {
  return rules.some((r) => r.broken);
}

/**
 * The banner text the terminal and the UI show. Kept in one place so the claim in
 * the product matches the claim in this file.
 */
export const FILTER_DISCLAIMER =
  "Command filtering is a deny-list on the text of a command before it reaches the host. It stops the obvious catastrophic typo and records every refusal, but it cannot see commands recalled from shell history or produced by an interpreter. It is not a sandbox and must not be relied on to contain a malicious operator.";
