/**
 * `file-filters.ts` — the ONE include/exclude engine behind RackMap's Files feature (T5).
 * *
 * Three consumers, one truth (`.rm-worktrees/briefs/AGENT-BRIEF-T5-RESEARCH.md` §8):
 *   (a) scheduled backup jobs decide what a run copies,
 *   (b) a "what would this match?" preview answers with identical semantics,
 *   (c) `lib/file-transfer-cmd.ts` turns the same spec into rsync/tar/rclone/aws arguments.
 * If those three disagreed, the UI promise would be a lie, so the semantics live HERE and
 * every other caller only ever FORMATS them.
 * *
 * Zero dependencies, no I/O, no clock: `nowMs` is supplied by the caller, so a job and a
 * preview that pass the same `nowMs` agree bit-for-bit on age conditions.
 * *
 * ============================================================================
 * TRUTH TABLE — how a subject is decided
 * ============================================================================
 * A `FilterSpec` holds two rule lists, `include` and `exclude`.
 * *
 *   • inside ONE rule, every present field is AND'ed   (ext AND glob AND maxBytes AND …)
 *   • across rules in a list results are OR'ed         (rule1 OR rule2 OR …)
 *   • an empty rule would match nothing and is rejected at parse time (never a silent "*")
 *   • an include list is SELECTIVE when some rule has a positive selector
 *     (`includeGlobs` | `includeRegex` | `ext` | `names` | `paths`). Selective means
 *     "only what it names"; non-selective (size/age/depth/type/hidden/glob-excludes only)
 *     means "everything that is not excluded, subject to those side-conditions".
 *   • EXCLUSION WINS. If an exclude rule matches, the subject is out whatever include says.
 *   • Patterns inside a rule are FIRST-MATCH-WINS over `includeGlobs` followed by
 *     `excludeGlobs` — i.e. rsync's filter-rule order, deliberately.
 * *
 *   | selective include | include matched | excluded | verdict |
 *   |-------------------|-----------------|----------|---------|
 *   | no                | –               | no       | keep    |
 *   | no                | –               | yes      | drop    |
 *   | yes               | yes             | no       | keep    |
 *   | yes               | yes             | yes      | drop    |
 *   | yes               | no              | –        | drop    |
 * *
 * DIRECTORIES. `test()` keeps a directory when it matches an include rule itself OR when a
 * descendant could still match, so a caller walking a tree never prunes the branch holding
 * the only hit. `prefixLive()` is the same question without a stat. Both are deliberately
 * OVER-APPROXIMATING (they may keep a directory whose subtree turns out to be empty): a
 * false "live" costs one directory read, a false pruning silently loses files. Jobs must
 * therefore test FILES for the copy set and treat directory verdicts as traversal advice.
 * *
 * SIDE-CONDITIONS AND MISSING EVIDENCE. Rules with a positive selector carry the pattern
 * only; size/age/depth live on dedicated side-condition rules. When the evidence is missing
 * (`bytes === null` — an S3 synthetic prefix, or an un-stat'ed directory) a side-condition
 * CANNOT decide: for files we fail closed (no evidence, no match); for directories we skip
 * the condition, because pruning a traversal branch on unknown stats would lose files. This
 * is the one asymmetry in the engine and it is stated in `describe()`.
 * *
 * HIDDEN FILES. Dotfiles are OUT unless some rule asks for them (`hidden: "include"`). A
 * subject is hidden when its name or ANY ancestor segment starts with `.` — matching the
 * operator's expectation. Hidden subjects never match a rule, but they never prune a branch
 * either, unless the whole branch is hidden (then nothing inside can match) — which is why
 * `authorized_keys` under `.ssh/` is correctly excluded while `.ssh` itself is not reported
 * as containing a match.
 * *
 * ============================================================================
 * WHAT PARSE TIME REFUSES
 * ============================================================================
 * The spec arrives from an HTTP body or a stored job row, so validation is hostile-input
 * shaped, and it always names the offending rule (`include[2].includeRegex[0]: …`) — it
 * never silently weakens a rule into doing something the operator did not ask for:
 *   • ≤ 50 rules per list, ≤ 20 patterns per field, ≤ 512 chars per pattern, plus a total
 *     pattern budget (a filter nobody can read is not a filter, and a huge pattern list is a
 *     DoS surface on every directory read);
 *   • every regex is compiled at parse time, with `i` only (no `g` — stateful `.test`), and
 *     rejected by name when invalid;
 *   • regexes are screened by `regexDenialReason()`, a CHEAP heuristic against the classic
 *     catastrophic-backtracking shapes (a quantified group inside a repetition, repetition
 *     counts above 999). HONEST LIMITATION: it is a refusal of two known shapes, not a
 *     decision procedure — undecidable in general. Callers evaluating user regexes over many
 *     paths must bound the path length;
 *   • globs: balanced `[`/`{`, braces ≤ 2 deep, no `.`/`..` segments (a glob must never be
 *     able to describe a path outside its root), no CR/LF/NUL (a CR would corrupt a
 *     generated `--exclude-from` file), no UNC/Windows-absolute globs, path ≤ 256 chars.
 * *
 * The `config` preset includes `.env*` on purpose — operators back their env files up. Those
 * bytes are SECRET MATERIAL: a backup containing them inherits the credential vault's
 * protections (RackMap's 0700 storage dir or an ACL-controlled bucket, never a share), and
 * `describe()` says it out loud. `certs` copies private keys with the same warning.
 */

/* ------------------------------------------------------------------ */
/* Public types                                                        */
/* ------------------------------------------------------------------ */

export interface FileFilterRule {
  /** Extension list without dots, case-insensitive: ["conf","yml"]. */
  ext?: string[];
  /** Glob over the root-relative path, `**` supported, rsync-flavoured grammar. */
  includeGlobs?: string[];
  excludeGlobs?: string[];
  /** Regex source strings, validated at parse time, tested against the relative path. */
  includeRegex?: string[];
  excludeRegex?: string[];
  /** Size bounds in bytes. Files only: directories pass so traversal can continue. */
  minBytes?: number;
  maxBytes?: number;
  /** Age vs the caller's `nowMs`; both are non-negative ms durations. */
  olderThanMs?: number;
  newerThanMs?: number;
  /** Which timestamp the age bounds compare against. Default "modified" (mtime). */
  timeField?: "modified" | "changed" | "accessed";
  /** Exact basename matches (case-sensitive). */
  names?: string[];
  /** Exact root-relative path matches (case-sensitive, no leading slash). */
  paths?: string[];
  /** Depth in path segments (`a/b.txt` is depth 2). */
  minDepth?: number;
  maxDepth?: number;
  type?: Array<"file" | "dir" | "symlink">;
  /** Dotfiles are excluded unless a rule (anywhere) says "include". */
  hidden?: "include" | "exclude";
  /** Named presets so the UI has one-click filters. */
  preset?: "config" | "logs" | "code" | "media" | "certs" | "nothing-but-config";
}

export interface FilterSpec {
  include: FileFilterRule[];
  exclude: FileFilterRule[];
}

export interface FilterSubject {
  /**
   * Root-relative, slash separated, no leading `./`. A trailing `/` marks a
   * directory (rsync convention) and forces `type: "dir"`.
   */
  path: string;
  /** Basename. Derived from `path` when omitted. */
  name?: string;
  type: "file" | "dir" | "symlink";
  /** `null` = unknown (S3 synthetic prefix, not stat'ed yet). */
  bytes: number | null;
  mtimeMs: number | null;
  ctimeMs?: number | null;
  atimeMs?: number | null;
}

export interface CompiledFilter {
  /** true = keep. Directories are kept whenever a descendant *might* match. */
  test(s: FilterSubject): boolean;
  /** Batch form of `test` (allocation-frugal streaming). */
  testAll(subjects: readonly FilterSubject[]): boolean[];
  /** Cheap pre-directory prune: false = nothing under this prefix can match. */
  prefixLive(prefix: string): boolean;
  /** Stable, human-readable explanation of the filter, one line per aspect. */
  describe(): string[];
  /** Every pattern actually evaluated, in evaluation order (diagnostics, tests). */
  patternSources(): string[];
  /** true when the include list can only ever name files explicitly. */
  readonly selective: boolean;
  /** Validated + normalised spec this was compiled from (never the raw input). */
  readonly spec: FilterSpec;
}

/** Error thrown by `parseFilterSpec`; `path` names the failing rule field. */
export class FilterParseError extends Error {
  readonly rulePath: string;
  constructor(message: string, rulePath: string) {
    super(message);
    this.name = "FilterParseError";
    this.rulePath = rulePath;
  }
}

/* ------------------------------------------------------------------ */
/* Limits                                                              */
/* ------------------------------------------------------------------ */

export const MAX_RULES_PER_LIST = 50;
export const MAX_PATTERNS_PER_FIELD = 20;
export const MAX_PATTERN_CHARS = 512;
export const MAX_GLOB_CHARS = 256;
export const MAX_REGEX_CHARS = 400;
/** Total character budget for every pattern in a spec (both lists). */
export const MAX_TOTAL_PATTERN_CHARS = 20_000;

const RULE_FIELDS: ReadonlyArray<keyof FileFilterRule> = [
  "preset", "ext", "includeGlobs", "excludeGlobs", "includeRegex", "excludeRegex",
  "names", "paths", "minBytes", "maxBytes", "olderThanMs", "newerThanMs", "timeField",
  "minDepth", "maxDepth", "type", "hidden",
];
/** Fields that make an include list "selective" (i.e. able to name files explicitly). */
const POSITIVE_FIELDS: ReadonlyArray<keyof FileFilterRule> = [
  "includeGlobs", "includeRegex", "ext", "names", "paths",
];
const TIME_FIELDS = new Set<string>(["modified", "changed", "accessed"]);
const TYPE_VALUES = new Set<string>(["file", "dir", "symlink"]);
const HIDDEN_MODES = new Set<string>(["include", "exclude"]);

/* ------------------------------------------------------------------ */
/* Presets                                                            */
/* ------------------------------------------------------------------ */

/**
 * One-click filters for the UI, kept as data so what the UI shows and what the
 * compiler runs cannot drift apart. A rule may set `preset` and add its own
 * fields; the two are merged (patterns deduplicated, order preserved).
 */
export const FILTER_PRESETS: Record<NonNullable<FileFilterRule["preset"]>, FileFilterRule> = {
  // NOTE: `**/.env*` catches `.env`, `.env.production`, … — secret material, see PRESET_WARNINGS.
  config: {
    includeGlobs: [
      "**/*.conf", "**/*.cfg", "**/*.yaml", "**/*.yml", "**/*.toml", "**/*.ini",
      "**/.env", "**/.env.*", "**/sshd_config", "**/authorized_keys", "**/sudoers",
    ],
    excludeGlobs: ["**/node_modules/**", "**/dist/**"],
    type: ["file"],
    hidden: "include",
  },
  // Live logs plus rotated siblings; the compressed archives nobody restores are out.
  logs: {
    includeGlobs: ["**/*.log", "**/*.log.*"],
    excludeGlobs: ["**/*.gz", "**/*.xz", "**/*.zst", "**/*.bz2", "**/*.zip"],
    type: ["file"],
  },
  code: {
    ext: [
      "ts", "tsx", "js", "jsx", "mjs", "cjs", "py", "go", "rs", "java", "kt", "rb", "php",
      "c", "h", "cc", "cpp", "hpp", "cs", "swift", "sh", "bash", "sql", "json", "toml", "yml", "yaml", "md",
    ],
    excludeGlobs: ["**/node_modules/**", "**/.git/**", "**/vendor/**", "**/dist/**", "**/build/**", "**/target/**"],
    type: ["file"],
  },
  media: {
    ext: ["jpg", "jpeg", "png", "gif", "webp", "svg", "heic", "tif", "tiff", "mp4", "mkv", "mov", "webm", "mp3", "flac", "wav", "ogg", "pdf", "epub"],
    type: ["file"],
  },
  // Deliberately includes private keys; this is a backup preset, and the warning below is
  // the price of using it. Never route the destination to a bucket you would not give the
  // vault's ACL to.
  certs: {
    includeGlobs: ["**/*.pem", "**/*.crt", "**/*.cer", "**/*.key", "**/*.p12", "**/*.pfx", "**/*.ca-bundle", "**/*.der"],
    type: ["file"],
    hidden: "include",
  },
  // The paranoid one: extensions ONLY. Proves the negative case (unextensioned config files
  // such as /etc/hosts, sudoers, nginx vhosts are NOT copied) in tests and in demos.
  "nothing-but-config": {
    ext: ["conf", "cfg", "yaml", "yml", "toml", "ini", "env"],
    type: ["file"],
    hidden: "include",
  },
};

/** Warnings a preset carries into `describe()` and into generated command notes. */
export const PRESET_WARNINGS: Record<NonNullable<FileFilterRule["preset"]>, string> = {
  config: "matches .env files, which hold secret material: whatever this copies inherits the credential vault's protections (RackMap's 0700 storage dir or an access-controlled bucket, never a share).",
  logs: "matches live log files, so a log written during the copy is necessarily truncated at the moment it was read.",
  code: "matches source files only; dist/build/target artefacts are excluded, so a restored tree needs a rebuild.",
  media: "matches media by extension; nothing is transcoded, deduplicated or verified after the copy.",
  certs: "copies PRIVATE KEYS (.key/.p12/.pfx): treat every destination of this filter as a secret store and restrict it accordingly.",
  "nothing-but-config": "extension allow-list only: a config file without a known extension (/etc/hosts, sudoers, an nginx vhost) is NOT matched — that is the point of the name.",
};

/* ------------------------------------------------------------------ */
/* Pattern grammar: validation                                         */
/* ------------------------------------------------------------------ */

function bad(message: string, rulePath: string): never {
  throw new FilterParseError(message, rulePath);
}

/** Rejects globs that are ambiguous, unbounded, root-escaping or newline-injecting. */
export function validateGlob(raw: unknown, where: string): asserts raw is string {
  if (typeof raw !== "string" || raw.trim() === "") {
    bad(`${where}: a glob must be a non-empty string.`, where);
  }
  if (raw.length > MAX_GLOB_CHARS) {
    bad(`${where}: a glob must be ${MAX_GLOB_CHARS} characters or fewer (got ${raw.length}).`, where);
  }
  if (/[\r\n\0]/.test(raw)) {
    bad(`${where}: a glob may not contain CR, LF or NUL (a newline would inject a second rule into a generated filter file).`, where);
  }
  if (raw.startsWith("\\\\") || /^[A-Za-z]:[\\/]/.test(raw)) {
    bad(`${where}: a glob must be a POSIX root-relative path, not a UNC or Windows-absolute path.`, where);
  }
  if (raw.includes("//")) bad(`${where}: a glob may not contain an empty path segment ("//").`, where);
  if (raw.endsWith("/")) {
    const inner = raw.slice(0, -1);
    if (inner === "" || inner.endsWith("/")) bad(`${where}: a glob may not end with an empty segment.`, where);
  }
  let braceDepth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === "\\") {
      if (i + 1 >= raw.length) bad(`${where}: a glob ends with a dangling backslash.`, where);
      i += 1;
      continue;
    }
    if (ch === "[") {
      let j = i + 1;
      if (raw[j] === "!" || raw[j] === "^") j += 1;
      if (raw[j] === "]") j += 1; // `[]]` — a literal `]` first is legal
      while (j < raw.length && raw[j] !== "]") {
        if (raw[j] === "\\") j += 1;
        j += 1;
      }
      if (j >= raw.length) bad(`${where}: unbalanced "[" in glob "${raw}".`, where);
      if (j === i + 1) bad(`${where}: empty character class "[]" in glob "${raw}".`, where);
      i = j;
      continue;
    }
    if (ch === "{") {
      braceDepth += 1;
      if (braceDepth > 2) bad(`${where}: braces may nest at most two deep in a glob.`, where);
      const close = findBraceClose(raw, i);
      if (close < 0) bad(`${where}: unbalanced "{" in glob "${raw}".`, where);
      const body = raw.slice(i + 1, close);
      if (!body.includes(",")) bad(`${where}: a glob brace set needs at least two alternatives ("{a,b}"), got "{${body}}".`, where);
      if (body.split(",").some((p) => p === "")) bad(`${where}: empty alternative in glob brace set "{${body}}".`, where);
      if (body.includes("**")) bad(`${where}: a glob brace set may not contain "**".`, where);
      i = close;
      continue;
    }
    if (ch === "}") bad(`${where}: unbalanced "}" in glob "${raw}".`, where);
  }
  for (const seg of raw.split("/")) {
    if (seg === "..") bad(`${where}: a glob may not contain ".." — a filter must never be able to describe a path outside its root.`, where);
    if (seg === ".") bad(`${where}: a glob may not contain "." (write the path without it).`, where);
  }
  if ((raw.match(/\*\*/g) ?? []).length > 4) {
    bad(`${where}: too many "**" components in glob "${raw}" (limit 4) — that is a search, not a filter.`, where);
  }
}

function findBraceClose(s: string, open: number): number {
  let depth = 0;
  for (let i = open; i < s.length; i += 1) {
    const ch = s[i]!;
    if (ch === "\\") {
      i += 1;
      continue;
    }
    if (ch === "{") depth += 1;
    else if (ch === "}") {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

/**
 * Cheap catastrophic-backtracking screen. HONEST LIMITATION (see header): this refuses the
 * two classic exponential shapes plus absurd repetition counts; it cannot decide the general
 * problem, and it does not pretend to.
 */
export function regexDenialReason(source: unknown, where: string): string | null {
  if (typeof source !== "string") return `${where}: a regular expression must be a string.`;
  if (source.length > MAX_REGEX_CHARS) return `${where}: a regular expression must be ${MAX_REGEX_CHARS} characters or fewer (got ${source.length}).`;
  if (/[\r\n\0]/.test(source)) return `${where}: a regular expression may not contain CR, LF or NUL.`;
  // Shape 1: a group that can itself repeat, repeated again — `(a+)+`, `(a|aa)*`, `(\w*\s*)*`.
  if (/\((?:[^()\\]|\\.)*[*+][^()]*[*+]\s*\)\s*[*+{]/.test(source) || /\((?:[^()\\]|\\.)*[*+]\)\s*[*+{]/.test(source)) {
    return `${where}: this regular expression could backtrack catastrophically (a repeated pattern inside a repeated group). Rewrite it without nesting a quantifier inside a quantified group.`;
  }
  // Shape 2: absurd counted repetition.
  if (/\{\s*\d{4,}\s*(?:,|\})/.test(source)) return `${where}: a repetition count above 999 is not allowed.`;
  // Shape 3: an ambiguous repetition — a QUANTIFIED group whose alternation branches can match
  // the same text at different LENGTHS (`(a|aa)+`, `(foo|foobar)*`, `(a|ab|abc){2,}`). Each
  // iteration may then consume a different number of characters, so a failing input has an
  // exponential number of ways to partition it: `"aaaaaaaaaaaaaaaaaaaa!"` takes seconds on
  // `(a|aa)+`. Branches that all consume the same length (`(jpg|png|gif)`, `(\d|\w)`) are fine,
  // and JS's backtracker is linear for those. The prefix test below is a deliberately coarse
  // over-approximation of "can match a common prefix": it refuses when one branch is literally
  // a prefix of another, which catches the whole family people actually write.
  for (const body of quantifiedGroupBodies(source)) {
    // Shape 3a: a repetition INSIDE a repetition, e.g. `((a|aa)+)+` or `((x+x)+)`. The two
    // regex screens above cannot see this, because their patterns cannot cross the inner pair
    // of parentheses — so it is checked structurally instead.
    if (quantifiedGroupBodies(body).length > 0) {
      return `${where}: this regular expression could backtrack catastrophically (a quantified group is nested inside another quantified group). Rewrite it without nesting repetitions, e.g. "((a|aa)+)+" as "(?:aa|a){1,80}".`;
    }
    const branches = splitTopLevelAlternatives(body);
    if (branches.length < 2) continue;
    for (let i = 0; i < branches.length; i++) {
      for (let j = i + 1; j < branches.length; j++) {
        const a = branches[i]!;
        const b = branches[j]!;
        if (a !== b && (a.startsWith(b) || b.startsWith(a))) {
          return `${where}: this regular expression could backtrack catastrophically (the quantified group "(${body})" can consume a different number of characters per repetition, so a failing input has exponentially many ways to split it; JS's backtracker is not linear here). Rewrite it so a repetition has one length ("(a|aa)+" becomes "a{2,40}"), or bound the total length another way.`;
        }
      }
    }
  }
  return null;
}

/**
 * Bodies of every group that is immediately followed by an UNCERTAINTY-ADDING quantifier:
 * `+`, `*`, `{n,}`, or an explicit `{min,max}` span. `{n}` exactly is skipped on purpose — a
 * fixed number of repetitions of a fixed-length group cannot branch exponentially, so refusing
 * it would only reject working filters.
 */
function quantifiedGroupBodies(source: string): string[] {
  const out: string[] = [];
  for (let i = 0; i < source.length; i++) {
    if (source[i] !== "(") continue;
    let depth = 0;
    for (let j = i; j < source.length; j++) {
      const ch = source[j];
      if (ch === "\\") { j++; continue; }
      if (ch === "(") depth++;
      else if (ch === ")") {
        depth--;
        if (depth === 0) {
          const after = source.slice(j + 1);
          // "greedy or lazy, but not a lookahead/lookbehind marker and not a possessive `++`".
          if (/^[*+](?![?+])/.test(after) || /^\{\d+,\d*\}/.test(after)) {
            out.push(source.slice(i + 1, j).replace(/^:(?:<?[=!])?/, ""));
          }
          i = j;
          break;
        }
      }
    }
  }
  return out;
}

/** Split a group body on top-level `|` only (nested groups, classes and escapes stay intact). */
function splitTopLevelAlternatives(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let cur = "";
  for (let i = 0; i < body.length; i++) {
    const ch = body[i];
    if (ch === "\\") { cur += ch + (body[i + 1] ?? ""); i++; continue; }
    if (ch === "(" || ch === "[") depth++;
    else if (ch === ")" || ch === "]") depth--;
    if (ch === "|" && depth === 0) { parts.push(cur); cur = ""; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts;
}

export function validateRegex(source: unknown, where: string): asserts source is string {
  const denial = regexDenialReason(source, where);
  if (denial) bad(denial, where);
  try {
    // Flags match the runtime exactly: `i` only. No `g` (stateful `.test()`), no `m`/`s`/`u`.
    new RegExp(source as string, "i");
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    bad(`${where}: "${source}" is not a valid regular expression — ${msg}`, where);
  }
}

/* ------------------------------------------------------------------ */
/* Pattern grammar: compiler                                           */
/* ------------------------------------------------------------------ */

function reEscape(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Translate one path segment (no `/`) into regex source. `""` = unsupported construct. */
function segmentToRegex(seg: string, allowDoubleStar: boolean): string | null {
  let out = "";
  let i = 0;
  while (i < seg.length) {
    const ch = seg[i]!;
    if (ch === "*") {
      if (seg[i + 1] === "*") {
        if (!allowDoubleStar) return null;
        i += 2;
        out += ".*";
        continue;
      }
      i += 1;
      out += "[^/]*";
      continue;
    }
    if (ch === "?") {
      i += 1;
      out += "[^/]";
      continue;
    }
    if (ch === "[") {
      const close = classCloseIndex(seg, i);
      if (close < 0) return null;
      let body = seg.slice(i + 1, close);
      let negated = false;
      if (body.startsWith("!") || body.startsWith("^")) {
        negated = true;
        body = body.slice(1);
      }
      // A class can never match `/`, negated or not (`[!a]` must not cross a directory).
      out += `[${negated ? "^/" : "/"}${body.replace(/[^\]\\-]/g, (c) => reEscape(c)).replace(/\\\\/g, "\\")}]`;
      i = close + 1;
      continue;
    }
    if (ch === "{") {
      const close = findBraceClose(seg, i);
      if (close < 0) return null;
      const alts = seg.slice(i + 1, close).split(",");
      const parts: string[] = [];
      for (const alt of alts) {
        const r = segmentToRegex(alt, false);
        if (r === null || alt === "") return null;
        parts.push(r);
      }
      out += `(?:${parts.join("|")})`;
      i = close + 1;
      continue;
    }
    if (ch === "\\") {
      const next = seg[i + 1];
      if (next === undefined) return null;
      out += reEscape(next);
      i += 2;
      continue;
    }
    out += reEscape(ch);
    i += 1;
  }
  return out;
}

function classCloseIndex(seg: string, open: number): number {
  let j = open + 1;
  if (seg[j] === "!" || seg[j] === "^") j += 1;
  if (seg[j] === "]") j += 1;
  while (j < seg.length) {
    if (seg[j] === "\\") {
      j += 2;
      continue;
    }
    if (seg[j] === "]") return j;
    j += 1;
  }
  return -1;
}

interface GlobPattern {
  source: string;
  /** true when the pattern was anchored (`/x` or contains a `/`): matched at the root. */
  anchored: boolean;
  /** Pattern path segments used for prefix alignment (`**` kept as its own segment). */
  align: string[];
  /** Full-path matcher — fully anchored `^…$` over the root-relative path. */
  pathRe: RegExp;
  /** true = "this directory and everything under it" (`X/**`, `X/`, `X***`). */
  subtree: boolean;
  /** true = the rule only ever matches directories (`X/`). */
  dirOnly: boolean;
  /** Deepest path length the pattern can match; `Infinity` when a `**` makes it unbounded. */
  maxSegments: number;
}

/** Depth gate shared by the file and directory evaluations. */
function depthOk(src: FileFilterRule, v: View): boolean {
  if (src.minDepth !== undefined && v.depth < src.minDepth) return false;
  if (src.maxDepth !== undefined && v.depth > src.maxDepth) return false;
  return true;
}

/**
 * Compile one validated glob. Grammar — deliberately rsync's, because the parity
 * between `compileFilter()` and the generated `--include`/`--exclude` list is the
 * entire reason one engine can serve browse, jobs and command generation:
 * *
 *   `?`     any single character except `/`
 *   `*`     any run of characters except `/`
 *   `**`    any run, including `/` (crosses directories)
 *   `X/`    directories only
 *   `X/**`  `X` and everything below it (same as rsync's `X***`)
 *   `/X`    anchored at the root; a pattern containing `/` is anchored too,
 *           and a pattern WITHOUT `/` matches the basename at any depth
 *   `[a-z]` character class, `[!a-z]` / `[^a-z]` negated; a class never matches `/`
 *   `{a,b}` alternation (optional in rsync; supported here, no nesting tricks)
 * *
 * Translation is into a FULLY ANCHORED regex (`^…$`) over the root-relative path, and
 * `..`/`.` segments are refused at validation, so no glob can describe a path outside its
 * root. Case sensitivity follows rsync's default: patterns are case-sensitive; only the
 * `ext` check is case-insensitive.
 */
function compileGlob(source: string): GlobPattern {
  let src = source;
  const rootAnchored = src.startsWith("/");
  if (rootAnchored) src = src.slice(1);
  let dirOnly = false;
  // rsync spells "this directory and everything under it" as `X***`; `X/**` is the
  // portable spelling we accept too. Both mean the same thing here.
  if (src.endsWith("***")) src = src.slice(0, -3);
  if (src.endsWith("/")) {
    dirOnly = true;
    src = src.slice(0, -1);
  }
  if (src === "") bad(`Glob "${source}" describes its root, not a filter.`, `glob:${source}`);

  // Collapse adjacent `**` (`a/**/**/b` === `a/**/b`) so the builder below stays simple.
  const segs = src.split("/").filter((seg, i, all) => !(seg === "**" && all[i - 1] === "**"));
  const trailingStar = segs[segs.length - 1] === "**";
  const anchored = rootAnchored || segs.length > 1;

  // Build `^…$` over the root-relative path; a `**` swallows its own separators:
  //   `**`        -> `.*`
  //   `**/b`      -> `(?:[^/]+/)*b`          b at any depth, including the root
  //   `a/**`      -> `a(?:/.*)?`             a itself plus everything below it
  //   `a/**/b`    -> `a/(?:[^/]+/)*b`        a/b and a/x/y/b — never `a//b`, never `../`
  let body = "";
  let skipSlash = false;
  for (let i = 0; i < segs.length; i += 1) {
    const seg = segs[i]!;
    if (seg === "**") {
      if (body === "") {
        if (i === segs.length - 1) {
          body = ".*";
          break;
        }
        body = "(?:[^/]+/)*";
        skipSlash = true;
        continue;
      }
      body += i === segs.length - 1 ? "(?:/.*)?" : "/(?:[^/]+/)*";
      skipSlash = i !== segs.length - 1;
      continue;
    }
    const r = segmentToRegex(seg, false);
    if (r === null) bad(`Unsupported glob pattern "${source}".`, `glob:${source}`);
    body += body === "" || skipSlash ? "" : "/";
    skipSlash = false;
    body += r;
  }
  if (body === "") body = ".*";
  // A pattern with no `/` is a BASENAME pattern: it matches at any depth (rsync semantics).
  const prefix = anchored ? "^" : "^(?:[^/]+/)*";

  return {
    source,
    anchored,
    align: segs,
    pathRe: new RegExp(`${prefix}(?:${body})$`, ""),
    subtree: trailingStar,
    dirOnly,
    maxSegments: segs.includes("**") ? Number.POSITIVE_INFINITY : segs.length,
  };
}

/**
 * Could this pattern still match something STRICTLY BELOW `dirSegs`? Used by
 * `prefixLive()` and `ruleCouldMatchUnder()`. Question answered with the standard NFA over
 * the pattern's segments (a `**` state may absorb a directory and stay put), over-approxi-
 * mating on purpose: a false "yes" costs one directory read, a false "no" silently loses
 * files, and only "no" prunes.
 */
function patternLiveUnder(p: GlobPattern, dirSegs: string[]): boolean {
  if (!p.anchored && p.align.length === 1) return true; // basename pattern: any directory may hold it
  if (dirSegs.length >= p.maxSegments) return false; // too deep already, and nothing is unbounded
  let live = new Set<number>([0]);
  for (const value of dirSegs) {
    const next = new Set<number>();
    for (let idx of [...live].sort((a, b) => a - b)) {
      while (idx < p.align.length && p.align[idx] === "**") {
        next.add(idx); // `**` absorbs this segment and stays
        idx += 1;
        next.add(idx); // or it absorbed nothing here
      }
      if (idx < p.align.length && p.align[idx] !== "**" && segmentCanEqual(p.align[idx]!, value)) next.add(idx + 1);
    }
    for (const idx of [...next]) {
      let j = idx;
      while (j < p.align.length && p.align[j] === "**") {
        next.add(j + 1);
        j += 1;
      }
    }
    live = next;
    if (live.size === 0) return false;
  }
  // Something strictly below exists iff a live state still has pattern segments left to fill.
  for (const idx of live) if (idx < p.align.length) return true;
  return false;
}

/** Can pattern segment `pat` match the single directory segment `value`? */
function segmentCanEqual(pat: string, value: string): boolean {
  if (!/[\\*?[\]{}]/.test(pat)) return pat === value;
  const r = segmentToRegex(pat, false);
  if (r === null) return false;
  try {
    return new RegExp(`^${r}$`).test(value);
  } catch {
    return false;
  }
}

/* ------------------------------------------------------------------ */
/* Parse + normalise                                                   */
/* ------------------------------------------------------------------ */

function asPatternList(value: unknown, where: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) bad(`${where} must be an array of strings.`, where);
  if (value.length > MAX_PATTERNS_PER_FIELD) {
    bad(`${where} may hold at most ${MAX_PATTERNS_PER_FIELD} entries (got ${value.length}).`, where);
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const at = `${where}[${i}]`;
    const v = value[i];
    if (typeof v !== "string") bad(`${at} must be a string.`, at);
    if (v.length > MAX_PATTERN_CHARS) bad(`${at} must be ${MAX_PATTERN_CHARS} characters or fewer (got ${v.length}).`, at);
    out.push(v);
  }
  return out.length ? out : undefined;
}

function asFiniteNumber(value: unknown, where: string): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value === "string") bad(`${where} must be a number, not the string "${value}". Sizes accept a unit suffix ("2MB"), durations accept ms/s/m/h/d/w ("7d").`, where);
  if (typeof value !== "number" || !Number.isFinite(value)) bad(`${where} must be a finite number.`, where);
  if (value < 0) bad(`${where} must not be negative (got ${value}).`, where);
  return value;
}

/** `2d`, `7`, `1.5h`, `500ms` → milliseconds. Explicit units so a UI may send human text. */
export function parseDurationMs(raw: unknown, where: string): number {
  const text = String(raw).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d|w)?$/.exec(text);
  if (!m) bad(`${where}: "${raw}" is not a duration; use a number of milliseconds or a suffix (ms/s/m/h/d/w), e.g. "7d".`, where);
  const n = Number(m[1]);
  if (!Number.isFinite(n)) bad(`${where}: "${raw}" is not a finite duration.`, where);
  const mult = { ms: 1, s: 1000, m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000 }[m[2] ?? "ms"]!;
  return Math.round(n * mult);
}

/** `500`, `2MB`, `1.5 GB` → bytes. */
export function parseSizeBytes(raw: unknown, where: string): number {
  const text = String(raw).trim().toLowerCase();
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|mb|gb|tb|k|m|g|t)?$/.exec(text);
  if (!m) bad(`${where}: "${raw}" is not a size; use a number of bytes or a kB/MB/GB/TB suffix.`, where);
  const mult = { b: 1, kb: 1024, k: 1024, mb: 1024 ** 2, m: 1024 ** 2, gb: 1024 ** 3, g: 1024 ** 3, tb: 1024 ** 4, t: 1024 ** 4 }[m[2] ?? "b"]!;
  const n = Number(m[1]);
  if (!Number.isFinite(n)) bad(`${where}: "${raw}" is not a finite size.`, where);
  return Math.round(n * mult);
}

function mergeUnique(base: string[] | undefined, extra: string[] | undefined): string[] | undefined {
  if (!extra) return base;
  const out = base ? base.slice() : [];
  for (const e of extra) if (!out.includes(e)) out.push(e);
  return out.length ? out : undefined;
}

function normaliseRule(input: unknown, where: string): FileFilterRule {
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    bad(`${where} must be an object.`, where);
  }
  const raw = input as Record<string, unknown>;
  for (const key of Object.keys(raw)) {
    if (!(RULE_FIELDS as readonly string[]).includes(key)) {
      bad(`${where} has an unknown field "${key}". Allowed: ${RULE_FIELDS.join(", ")}.`, where);
    }
    if (raw[key] === undefined) bad(`${where}.${key} is present but undefined; omit it instead.`, where);
  }

  const rule: FileFilterRule = {};

  if (raw["preset"] !== undefined) {
    const p = raw["preset"];
    if (typeof p !== "string" || !(p in FILTER_PRESETS)) {
      bad(`${where}.preset must be one of: ${Object.keys(FILTER_PRESETS).join(", ")}.`, `${where}.preset`);
    }
    Object.assign(rule, JSON.parse(JSON.stringify(FILTER_PRESETS[p as keyof typeof FILTER_PRESETS])) as FileFilterRule);
    rule.preset = p as NonNullable<FileFilterRule["preset"]>;
  }

  const extIn = asPatternList(raw["ext"], `${where}.ext`);
  if (extIn) {
    const ext: string[] = [];
    for (let i = 0; i < extIn.length; i += 1) {
      const at = `${where}.ext[${i}]`;
      let e = extIn[i]!.trim().toLowerCase();
      while (e.startsWith(".")) e = e.slice(1);
      if (e === "") bad(`${at} is empty after trimming; list extensions without a dot, e.g. "conf".`, at);
      if (e.length > 16 || /[\\/*?[\]{}\s]/.test(e)) {
        bad(`${at} "${extIn[i]}" is not an extension: 1-16 characters, no dots, slashes, globs or whitespace.`, at);
      }
      if (!ext.includes(e)) ext.push(e);
    }
    rule.ext = mergeUnique(rule.ext, ext);
  }

  for (const field of ["includeGlobs", "excludeGlobs"] as const) {
    const list = asPatternList(raw[field], `${where}.${field}`);
    if (!list) continue;
    const clean: string[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const at = `${where}.${field}[${i}]`;
      validateGlob(list[i], at);
      clean.push((list[i] as string).replace(/^\.\//, ""));
    }
    rule[field] = mergeUnique(rule[field], clean);
  }

  for (const field of ["includeRegex", "excludeRegex"] as const) {
    const list = asPatternList(raw[field], `${where}.${field}`);
    if (!list) continue;
    const clean: string[] = [];
    for (let i = 0; i < list.length; i += 1) {
      const at = `${where}.${field}[${i}]`;
      validateRegex(list[i], at);
      clean.push(list[i] as string);
    }
    rule[field] = mergeUnique(rule[field], clean);
  }

  const names = asPatternList(raw["names"], `${where}.names`);
  if (names) {
    const clean: string[] = [];
    for (let i = 0; i < names.length; i += 1) {
      const at = `${where}.names[${i}]`;
      const n = names[i]!;
      if (n === "" || n === "." || n === "..") bad(`${at} must be a real basename.`, at);
      if (n.includes("/")) bad(`${at} must be a basename without "/" (got "${n}"). Use "paths" for a full relative path.`, at);
      if (n.length > 255) bad(`${at} is longer than 255 characters.`, at);
      if (!clean.includes(n)) clean.push(n);
    }
    rule.names = mergeUnique(rule.names, clean);
  }

  const paths = asPatternList(raw["paths"], `${where}.paths`);
  if (paths) {
    const clean: string[] = [];
    for (let i = 0; i < paths.length; i += 1) {
      const at = `${where}.paths[${i}]`;
      let p = paths[i]!.trim().replace(/^\.\//, "");
      if (p === "") bad(`${at} is empty.`, at);
      if (p.startsWith("/") || p.startsWith("\\\\") || /^[A-Za-z]:/.test(p)) {
        bad(`${at} must be root-relative, not absolute (got "${paths[i]}").`, at);
      }
      if (/[\\]/.test(p)) bad(`${at} must use "/" as separator (got "${paths[i]}").`, at);
      for (const seg of p.split("/")) {
        if (seg === "..") bad(`${at} may not contain "..".`, at);
        if (seg === "." || seg === "") bad(`${at} has an empty or "." path segment.`, at);
      }
      if (!clean.includes(p)) clean.push(p);
    }
    rule.paths = mergeUnique(rule.paths, clean);
  }

  const minBytes = raw["minBytes"] === undefined ? undefined : parseSizeBytes(raw["minBytes"], `${where}.minBytes`);
  const maxBytes = raw["maxBytes"] === undefined ? undefined : parseSizeBytes(raw["maxBytes"], `${where}.maxBytes`);
  if (minBytes !== undefined) rule.minBytes = minBytes;
  if (maxBytes !== undefined) rule.maxBytes = maxBytes;
  if (minBytes !== undefined && maxBytes !== undefined && minBytes > maxBytes) {
    bad(`${where}: minBytes (${minBytes}) is greater than maxBytes (${maxBytes}).`, where);
  }

  const older = raw["olderThanMs"] === undefined ? undefined : parseDurationMs(raw["olderThanMs"], `${where}.olderThanMs`);
  const newer = raw["newerThanMs"] === undefined ? undefined : parseDurationMs(raw["newerThanMs"], `${where}.newerThanMs`);
  // `olderThanMs: 0` states no constraint; dropping it keeps `describe()` honest.
  if (older !== undefined && older > 0) rule.olderThanMs = older;
  if (newer !== undefined) rule.newerThanMs = newer;
  const olderEff = rule.olderThanMs;
  const newerEff = rule.newerThanMs;
  if (olderEff !== undefined && newerEff !== undefined && olderEff === 0 && newerEff === 0) {
    bad(`${where}: olderThanMs and newerThanMs are both zero, which matches nothing.`, where);
  }

  if (raw["timeField"] !== undefined) {
    if (typeof raw["timeField"] !== "string" || !TIME_FIELDS.has(raw["timeField"])) {
      bad(`${where}.timeField must be one of: modified, changed, accessed.`, `${where}.timeField`);
    }
    rule.timeField = raw["timeField"] as FileFilterRule["timeField"];
  }

  // A time bound is meaningless with mtime and no mtime available; keep the intent explicit.
  if ((rule.olderThanMs !== undefined || rule.newerThanMs !== undefined) && raw["timeField"] === undefined) {
    rule.timeField = "modified";
  }

  if (raw["type"] !== undefined) {
    const t = raw["type"];
    if (!Array.isArray(t) || t.length === 0) bad(`${where}.type must be a non-empty array of file/dir/symlink.`, `${where}.type`);
    const types: Array<"file" | "dir" | "symlink"> = [];
    for (const v of t as unknown[]) {
      if (typeof v !== "string" || !TYPE_VALUES.has(v)) {
        bad(`${where}.type accepts only file, dir, symlink (got ${JSON.stringify(v)}).`, `${where}.type`);
      }
      if (!types.includes(v as "file")) types.push(v as "file");
    }
    rule.type = mergeUnique(rule.type as string[] | undefined, types as unknown as string[]) as FileFilterRule["type"];
  }

  if (raw["hidden"] !== undefined) {
    if (typeof raw["hidden"] !== "string" || !HIDDEN_MODES.has(raw["hidden"])) {
      bad(`${where}.hidden must be "include" or "exclude".`, `${where}.hidden`);
    }
    rule.hidden = raw["hidden"] as FileFilterRule["hidden"];
  }

  const minDepth = asFiniteNumber(raw["minDepth"], `${where}.minDepth`);
  const maxDepth = asFiniteNumber(raw["maxDepth"], `${where}.maxDepth`);
  if (minDepth !== undefined) {
    if (!Number.isInteger(minDepth)) bad(`${where}.minDepth must be an integer.`, `${where}.minDepth`);
    rule.minDepth = Math.max(0, Math.round(minDepth));
  }
  if (maxDepth !== undefined) {
    if (!Number.isInteger(maxDepth)) bad(`${where}.maxDepth must be an integer.`, `${where}.maxDepth`);
    rule.maxDepth = Math.round(maxDepth);
  }
  if (rule.minDepth !== undefined && rule.maxDepth !== undefined && rule.minDepth > rule.maxDepth) {
    bad(`${where}: minDepth (${rule.minDepth}) is greater than maxDepth (${rule.maxDepth}).`, where);
  }

  if (!ruleHasAnyField(rule)) bad(`${where} sets no fields; an empty rule matches nothing — remove it instead of leaving it in.`, where);
  return rule;
}

function ruleHasAnyField(rule: FileFilterRule): boolean {
  return RULE_FIELDS.some((f) => {
    const v = rule[f];
    if (v === undefined) return false;
    if (Array.isArray(v)) return v.length > 0;
    return true;
  });
}

function hasPositiveSelector(rule: FileFilterRule): boolean {
  return POSITIVE_FIELDS.some((f) => Array.isArray(rule[f]) && (rule[f] as unknown[]).length > 0);
}

/**
 * Validate and normalise an untrusted filter spec. Total: it returns a `FilterSpec`
 * or throws `FilterParseError` naming the exact rule field — never `undefined`, never a
 * silently weakened rule.
 * *
 * Accepted shapes (all three are what the UI or a stored job row sends):
 *   `{ include: [...], exclude: [...] }` · `[rule, rule]` (include-only) · `null`/`undefined`
 */
export function parseFilterSpec(raw: unknown): FilterSpec {
  if (raw === undefined || raw === null) return { include: [], exclude: [] };
  if (Array.isArray(raw)) {
    if (raw.length > MAX_RULES_PER_LIST) {
      bad(`"include" has ${raw.length} rules; the limit is ${MAX_RULES_PER_LIST} (a bigger rule set is a DoS surface, not a filter).`, "include");
    }
    return { include: raw.map((r, i) => normaliseRule(r, `include[${i}]`)), exclude: [] };
  }
  if (typeof raw !== "object") bad(`A filter spec must be an object with "include"/"exclude" lists (got ${typeof raw}).`, "spec");

  const input = raw as Record<string, unknown>;
  for (const key of Object.keys(input)) {
    if (key !== "include" && key !== "exclude") {
      bad(`A filter spec has an unknown field "${key}"; expected "include" and/or "exclude".`, `spec.${key}`);
    }
  }

  const out: FilterSpec = { include: [], exclude: [] };
  for (const key of ["include", "exclude"] as const) {
    const list = input[key];
    if (list === undefined || list === null) continue;
    if (!Array.isArray(list)) bad(`"${key}" must be an array of rules.`, key);
    if (list.length > MAX_RULES_PER_LIST) {
      bad(`"${key}" has ${list.length} rules; the limit is ${MAX_RULES_PER_LIST} (a bigger rule set is a DoS surface, not a filter).`, key);
    }
    out[key] = list.map((r, i) => normaliseRule(r, `${key}[${i}]`));
  }

  let total = 0;
  for (const list of [out.include, out.exclude]) {
    for (const rule of list) {
      total += patternStrings(rule).reduce((n, s) => n + s.length + 8, 0);
    }
  }
  if (total > MAX_TOTAL_PATTERN_CHARS) {
    bad(
      `The spec carries ${total} characters of pattern across ${out.include.length + out.exclude.length} rules; the limit is ${MAX_TOTAL_PATTERN_CHARS}. Use fewer or shorter patterns.`,
      "spec",
    );
  }
  return out;
}

function patternStrings(rule: FileFilterRule): string[] {
  return [
    ...(rule.includeGlobs ?? []), ...(rule.excludeGlobs ?? []),
    ...(rule.includeRegex ?? []), ...(rule.excludeRegex ?? []),
    ...(rule.names ?? []), ...(rule.paths ?? []), ...(rule.ext ?? []),
  ];
}

/* ------------------------------------------------------------------ */
/* Compile                                                            */
/* ------------------------------------------------------------------ */

interface CompiledRule {
  src: FileFilterRule;
  incGlobs: GlobPattern[];
  excGlobs: GlobPattern[];
  /** Ordered first-match-wins list: include globs then exclude globs (rsync order). */
  ordered: Array<{ p: GlobPattern; allow: boolean }>;
  incRe: RegExp[];
  excRe: RegExp[];
  ext: Set<string> | null;
  names: Set<string> | null;
  paths: Set<string> | null;
  warning: string | null;
  positive: boolean;
}

function compileRule(src: FileFilterRule): CompiledRule {
  const incGlobs = (src.includeGlobs ?? []).map(compileGlob);
  const excGlobs = (src.excludeGlobs ?? []).map(compileGlob);
  const bySource = new Map<string, { p: GlobPattern; allow: boolean }>();
  for (const p of incGlobs) bySource.set(p.source, { p, allow: true });
  for (const p of excGlobs) bySource.set(p.source, { p, allow: false });
  const ordered: Array<{ p: GlobPattern; allow: boolean }> = [];
  for (const g of src.includeGlobs ?? []) {
    const e = bySource.get(g);
    if (e && e.allow) ordered.push(e);
  }
  for (const g of src.excludeGlobs ?? []) {
    const e = bySource.get(g);
    if (e && !e.allow) ordered.push(e);
  }
  return {
    src,
    incGlobs,
    excGlobs,
    ordered,
    incRe: (src.includeRegex ?? []).map((s) => new RegExp(s, "i")),
    excRe: (src.excludeRegex ?? []).map((s) => new RegExp(s, "i")),
    ext: src.ext?.length ? new Set(src.ext) : null,
    names: src.names?.length ? new Set(src.names) : null,
    paths: src.paths?.length ? new Set(src.paths) : null,
    warning: src.preset ? PRESET_WARNINGS[src.preset] : null,
    positive: hasPositiveSelector(src),
  };
}

interface View {
  path: string;
  name: string;
  type: "file" | "dir" | "symlink";
  segs: string[];
  depth: number;
  bytes: number | null;
  mtimeMs: number | null;
  ctimeMs: number | null;
  atimeMs: number | null;
  hidden: boolean;
}

function baseName(path: string): string {
  const i = path.lastIndexOf("/");
  return i < 0 ? path : path.slice(i + 1);
}

function normalise(s: FilterSubject): View | null {
  if (typeof s?.path !== "string") return null;
  let path = s.path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/^\/+/, "");
  let type: "file" | "dir" | "symlink" = s.type === "dir" || s.type === "symlink" ? s.type : "file";
  if (path.endsWith("/")) {
    path = path.replace(/\/+$/, "");
    type = "dir"; // a trailing slash IS a directory declaration (rsync convention)
  }
  if (path === "" || path.split("/").includes("..")) return null; // cannot be inside any root
  const segs = path.split("/");
  return {
    path,
    name: typeof s.name === "string" && s.name !== "" ? s.name : baseName(path),
    type,
    segs,
    depth: segs.length,
    bytes: typeof s.bytes === "number" && Number.isFinite(s.bytes) ? s.bytes : null,
    mtimeMs: typeof s.mtimeMs === "number" && Number.isFinite(s.mtimeMs) ? s.mtimeMs : null,
    ctimeMs: typeof s.ctimeMs === "number" && Number.isFinite(s.ctimeMs) ? s.ctimeMs : null,
    atimeMs: typeof s.atimeMs === "number" && Number.isFinite(s.atimeMs) ? s.atimeMs : null,
    hidden: segs.some((seg) => seg.startsWith(".")),
  };
}

function timeOf(v: View, field: FileFilterRule["timeField"]): number | null {
  if (field === "changed") return v.ctimeMs;
  if (field === "accessed") return v.atimeMs;
  return v.mtimeMs;
}

/**
 * Pattern part of a rule. The model is stated once, here, and every other comment in this
 * file defers to it (see also the truth table at the top of the module):
 * *
 *  1. NEGATIVE selectors veto first. `excludeGlobs` / `excludeRegex` are a carve-out: if one
 *     hits, the rule does not match, whatever the positive selectors say. That is what makes
 *     "exclusion wins over inclusion" true *inside* a rule — and it is why the generated
 *     rsync argument list puts the negatives before the positives (rsync is first-match-wins;
 *     with the includes first a carved-out path would be copied).
 *  2. POSITIVE selectors are grouped and the groups AND:
 *       - `includeGlobs`   (a glob list; matches by path)
 *       - `includeRegex`   (a regex list; matches by path)
 *       - the NAME group: `ext` OR `names` OR `paths` — identity-by-name selectors, which an
 *         operator combining plainly means as alternatives ("these extensions, plus these two
 *         files"). Keeping them in one OR'ed group is the single deliberate exception to
 *         "fields AND"; it is tested (`ext` + `names` in one rule) and documented in
 *         `docs/file-transfer-commands.md`. Putting `ext` against `includeGlobs` or
 *         `includeRegex` IS an AND, which is how "config files deeper than one level" is written.
 *     A list OR's internally; a present group must be satisfied. A rule with no positive
 *     group at all matches everything its side-conditions allow.
 *  3. A dir-only glob (`node_modules/`) can only match a subject of type `dir`.
 */
function patternAccepts(r: CompiledRule, v: View): boolean {
  for (const p of r.excGlobs) {
    if (p.dirOnly && v.type !== "dir") continue;
    if (p.pathRe.test(v.path)) return false;
  }
  if (r.excRe.length > 0) {
    for (const re of r.excRe) if (re.test(v.path)) return false;
  }

  const globRequired = r.incGlobs.length > 0;
  if (globRequired) {
    let hit = false;
    for (const p of r.incGlobs) {
      if (p.dirOnly && v.type !== "dir") continue;
      if (p.pathRe.test(v.path)) {
        hit = true;
        break;
      }
    }
    if (!hit) return false;
  }

  if (r.incRe.length > 0) {
    let hit = false;
    for (const re of r.incRe) if (re.test(v.path)) {
      hit = true;
      break;
    }
    if (!hit) return false;
  }

  if (r.ext !== null || r.names !== null || r.paths !== null) {
    const e = extOf(v.name);
    const hit =
      (r.paths !== null && r.paths.has(v.path)) ||
      (r.names !== null && r.names.has(v.name)) ||
      (r.ext !== null && e !== null && r.ext.has(e));
    if (!hit) return false;
  }
  return true;
}

/** Extension of a basename, lower-cased; `null` for dotfiles like `.env` and for `Makefile`. */
function extOf(name: string): string | null {
  const i = name.lastIndexOf(".");
  if (i <= 0) return null;
  return name.slice(i + 1).toLowerCase();
}

/**
 * Over-approximate traversal answer: "could this rule match anything STRICTLY UNDER
 * `dirSegs`?". A false `true` costs one directory read; a false `false` loses files, so every
 * unknowable case answers `true`.
 */
function ruleCouldMatchUnder(r: CompiledRule, dirSegs: string[], excludesHidden: boolean): boolean {
  const hiddenMode = r.src.hidden ?? (excludesHidden ? "exclude" : "include");
  if (hiddenMode === "exclude" && dirSegs.some((s) => s.startsWith("."))) return false;
  if (r.src.maxDepth !== undefined && dirSegs.length + 1 > r.src.maxDepth) return false;

  if (r.incGlobs.length > 0 && !r.incGlobs.some((p) => patternLiveUnder(p, dirSegs))) return false;
  if (r.paths !== null) {
    const dp = `${dirSegs.join("/")}/`;
    if (![...r.paths].some((p) => p.startsWith(dp))) return false;
  }
  if (r.src.type && !r.src.type.includes("file") && !r.src.type.includes("dir") && !r.src.type.includes("symlink")) return false;
  // `ext` / `names` / regex / side-condition-only rules can be satisfied at an unknown depth.
  return true;
}

/* ------------------------------------------------------------------ */
/* compileFilter                                                      */
/* ------------------------------------------------------------------ */

/**
 * Compile a validated spec into a reusable evaluator. `opts.nowMs` is the ONLY clock in this
 * module (nothing here calls `Date.now()`), so a job and a preview that pass the same `nowMs`
 * replay byte-identical decisions — that is what makes "this matches 4,127 files / 3.2 GB"
 * comparable with what the job actually copied.
 */
export function compileFilter(spec: FilterSpec, opts: { nowMs: number }): CompiledFilter {
  if (typeof opts?.nowMs !== "number" || !Number.isFinite(opts.nowMs)) {
    throw new TypeError("compileFilter requires a finite opts.nowMs — the caller owns the clock.");
  }
  const include = spec.include.map(compileRule);
  const exclude = spec.exclude.map(compileRule);
  const nowMs = opts.nowMs;
  const excludesHidden = ![...include, ...exclude].some((r) => r.src.hidden === "include");
  const selective = include.some((r) => r.positive);

  const withAge = (src: FileFilterRule, v: View): { ok: boolean; unevaluated: boolean } => {
    let unevaluated = false;
    if (src.minBytes !== undefined || src.maxBytes !== undefined) {
      if (v.bytes === null) {
        unevaluated = true;
      } else {
        if (src.minBytes !== undefined && v.bytes < src.minBytes) return { ok: false, unevaluated: false };
        if (src.maxBytes !== undefined && v.bytes > src.maxBytes) return { ok: false, unevaluated: false };
      }
    }
    if (src.olderThanMs !== undefined || src.newerThanMs !== undefined) {
      const t = timeOf(v, src.timeField);
      if (t === null) {
        unevaluated = true;
      } else {
        const age = nowMs - t;
        if (src.olderThanMs !== undefined && age < src.olderThanMs) return { ok: false, unevaluated: false };
        if (src.newerThanMs !== undefined && age > src.newerThanMs) return { ok: false, unevaluated: false };
      }
    }
    return { ok: true, unevaluated };
  };

  /** Non-strict variant used for files (fails closed) and dirs (skips) from one place. */
  const fileSide = (src: FileFilterRule, v: View): boolean => {
    if (src.minBytes !== undefined || src.maxBytes !== undefined) {
      if (v.bytes === null) return false;
      if (src.minBytes !== undefined && v.bytes < src.minBytes) return false;
      if (src.maxBytes !== undefined && v.bytes > src.maxBytes) return false;
    }
    if (src.olderThanMs !== undefined || src.newerThanMs !== undefined) {
      const t = timeOf(v, src.timeField);
      if (t === null) return false;
      const age = nowMs - t;
      if (src.olderThanMs !== undefined && age < src.olderThanMs) return false;
      if (src.newerThanMs !== undefined && age > src.newerThanMs) return false;
    }
    return true;
  };

  const acceptsFile = (r: CompiledRule, v: View): boolean => {
    if (r.src.type && !r.src.type.includes(v.type)) return false;
    if (v.hidden && (r.src.hidden ?? (excludesHidden ? "exclude" : "include")) === "exclude") return false;
    if (!patternAccepts(r, v)) return false;
    if (!depthOk(r.src, v)) return false;
    return fileSide(r.src, v);
  };

  /** A directory may be "kept" because a descendant could match (over-approximate). */
  const dirCouldHoldMatch = (segs: string[]): boolean => {
    if (include.length === 0) return true;
    if (!selective) return true; // non-selective include list: everything not excluded is copied
    for (const r of include) if (ruleCouldMatchUnder(r, segs, excludesHidden)) return true;
    return false;
  };

  const nonEmpty = include.length + exclude.length > 0;
  const dirVerdict = (segs: string[], stats: { bytes: number | null; mtimeMs: number | null; ctimeMs: number | null; atimeMs: number | null }): boolean => {
    const v: View = {
      path: segs.join("/"),
      name: segs[segs.length - 1]!,
      type: "dir",
      segs,
      depth: segs.length,
      bytes: stats.bytes,
      mtimeMs: stats.mtimeMs,
      ctimeMs: stats.ctimeMs,
      atimeMs: stats.atimeMs,
      hidden: segs.some((s) => s.startsWith(".")),
    };
    // 0. Dotfile trees are pruned whole for any non-empty spec that did not ask for them;
    //    a file inside one fails closed too (`.hidden` covers every ancestor segment).
    if (nonEmpty && excludesHidden && v.hidden) return false;
    // 1. An excluded directory is PRUNED — exactly what rsync does with `--exclude=node_modules/`.
    //    Only a *definite* exclusion prunes: a rule we could not fully check (no stats) does not.
    for (const r of exclude) {
      if (r.src.type && !r.src.type.includes("dir")) continue;
      if (v.hidden && (r.src.hidden ?? (excludesHidden ? "exclude" : "include")) === "exclude") continue;
      if (!patternAccepts(r, v)) continue;
      if (!depthOk(r.src, v)) continue;
      const sc = withAge(r.src, v);
      if (sc.ok && !sc.unevaluated) return false;
    }
    // 2. Nothing excluded it. Non-selective include sets keep directories for traversal.
    if (include.length === 0 || !selective) return true;
    // 3. A directory matching an include rule directly is kept.
    for (const r of include) {
      if (r.src.type && !r.src.type.includes("dir")) continue;
      if (v.hidden && (r.src.hidden ?? (excludesHidden ? "exclude" : "include")) === "exclude") continue;
      if (!patternAccepts(r, v)) continue;
      if (!depthOk(r.src, v)) continue;
      return true;
    }
    // 4. Only a possible descendant keeps it.
    return dirCouldHoldMatch(segs);
  };

  /**
   * Rsync never opens a directory it has excluded, so an exclusion that DEFINITELY matches an
   * ancestor directory removes everything below it. This walks the ancestor chain (depth 1 …
   * n-1) with no stats for those ancestors, which means side-conditions cannot be checked and
   * therefore cannot veto — the honest, conservative reading. Cost is O(depth x exclude-rules)
   * per file; `testAll` amortises it by remembering prefixes already answered.
   */
  const ancestorExcluded = (segs: string[]): boolean => {
    for (let k = 1; k < segs.length; k += 1) {
      const anc = segs.slice(0, k);
      const v: View = {
        path: anc.join("/"),
        name: anc[anc.length - 1]!,
        type: "dir",
        segs: anc,
        depth: k,
        bytes: null,
        mtimeMs: null,
        ctimeMs: null,
        atimeMs: null,
        hidden: anc.some((x) => x.startsWith(".")),
      };
      for (const r of exclude) {
        if (r.src.type && !r.src.type.includes("dir")) continue;
        if (v.hidden && (r.src.hidden ?? (excludesHidden ? "exclude" : "include")) === "exclude") continue;
        if (!patternAccepts(r, v)) continue;
        if (!depthOk(r.src, v)) continue;
        if (withAge(r.src, v).ok) return true;
      }
    }
    return false;
  };

  const self: CompiledFilter = {
    spec,
    selective,
    test(s: FilterSubject): boolean {
      const v = normalise(s);
      if (!v) return false;
      if (v.type === "dir") {
        return dirVerdict(v.segs, { bytes: v.bytes, mtimeMs: v.mtimeMs, ctimeMs: v.ctimeMs, atimeMs: v.atimeMs });
      }
      for (const r of exclude) if (acceptsFile(r, v)) return false;
      if (ancestorExcluded(v.segs)) return false;
      if (nonEmpty && excludesHidden && v.hidden) return false;
      if (include.length === 0) return true;
      return include.some((r) => acceptsFile(r, v));
    },
    testAll(subjects) {
      const out: boolean[] = new Array(subjects.length);
      // Prefix memo: `ancestorExcluded` is the only super-linear part of `test`, and a real
      // walk asks the same question for every sibling in a directory.
      const memo = new Map<string, boolean>();
      const ancExcluded = (segs: string[]): boolean => {
        const key = segs.slice(0, -1).join("/");
        const hit = memo.get(key);
        if (hit !== undefined) return hit;
        const res = ancestorExcluded(segs);
        memo.set(key, res);
        return res;
      };
      for (let i = 0; i < subjects.length; i += 1) {
        const s = subjects[i]!;
        const v = normalise(s);
        if (!v) {
          out[i] = false;
          continue;
        }
        if (v.type === "dir") {
          out[i] = dirVerdict(v.segs, { bytes: v.bytes, mtimeMs: v.mtimeMs, ctimeMs: v.ctimeMs, atimeMs: v.atimeMs });
          continue;
        }
        let ok = true;
        for (const r of exclude) if (acceptsFile(r, v)) {
          ok = false;
          break;
        }
        if (ok && ancExcluded(v.segs)) ok = false;
        if (ok && nonEmpty && excludesHidden && v.hidden) ok = false;
        if (ok && include.length > 0) ok = include.some((r) => acceptsFile(r, v));
        out[i] = ok;
      }
      return out;
    },
    prefixLive(prefix: string): boolean {
      const segs = String(prefix ?? "")
        .replace(/\\/g, "/")
        .replace(/^\.\//, "")
        .replace(/^\/+/, "")
        .replace(/\/+$/, "")
        .split("/")
        .filter((x) => x !== "");
      if (segs.includes("..")) return false;
      if (segs.length === 0) return true;
      // No stats: the honest answer. `descendantEscapesExclude` is folded into `dirVerdict`
      // by the "definite exclusion only" rule above.
      return dirVerdict(segs, { bytes: null, mtimeMs: null, ctimeMs: null, atimeMs: null });
    },
    describe() {
      const lines: string[] = [];
      lines.push(
        selective
          ? "Selective include set: only files an include rule names can be copied; everything else is excluded (rsync gets the trailing --exclude='*' sentinel)."
          : "No selective include rule: everything that is not excluded is copied, subject to the side-conditions below.",
      );
      const fmt = (kind: "include" | "exclude", r: FileFilterRule, i: number) => {
        const bits: string[] = [];
        if (r.preset) bits.push(`preset=${r.preset}`);
        if (r.includeGlobs?.length) bits.push(`globs: ${r.includeGlobs.join(" ")}`);
        if (r.excludeGlobs?.length) bits.push(`glob-excludes: ${r.excludeGlobs.join(" ")}`);
        if (r.includeRegex?.length) bits.push(`regex: ${r.includeRegex.join(" | ")}`);
        if (r.excludeRegex?.length) bits.push(`regex-excludes: ${r.excludeRegex.join(" | ")}`);
        if (r.ext?.length) bits.push(`ext: .${r.ext.join(" .")}`);
        if (r.names?.length) bits.push(`names: ${r.names.join(" ")}`);
        if (r.paths?.length) bits.push(`paths: ${r.paths.join(" ")}`);
        if (r.minBytes !== undefined) bits.push(`size >= ${r.minBytes} B`);
        if (r.maxBytes !== undefined) bits.push(`size <= ${r.maxBytes} B`);
        if (r.olderThanMs !== undefined) bits.push(`${r.timeField ?? "modified"} time older than ${msToHuman(r.olderThanMs)}`);
        if (r.newerThanMs !== undefined) bits.push(`${r.timeField ?? "modified"} time newer than ${msToHuman(r.newerThanMs)}`);
        if (r.minDepth !== undefined || r.maxDepth !== undefined) bits.push(`depth ${r.minDepth ?? 0}..${r.maxDepth ?? "any"}`);
        if (r.type?.length) bits.push(`type: ${r.type.join("|")}`);
        if (r.hidden) bits.push(`hidden: ${r.hidden}`);
        return `${kind}[${i}] ${bits.join("; ")}`;
      };
      include.forEach((r, i) => lines.push(fmt("include", r.src, i)));
      exclude.forEach((r, i) => lines.push(fmt("exclude", r.src, i)));
      for (const r of [...include, ...exclude]) if (r.warning) lines.push(`warning: ${r.warning}`);
      if (excludesHidden) lines.push("Dotfiles are excluded: no rule asks for hidden files.");
      lines.push("ext, names and paths form one OR'ed name group; includeGlobs and includeRegex AND with it and with each other.");
      lines.push("Directories are kept whenever a descendant might match, so a directory can be kept while nothing under it copies. File verdicts are the copy set.");
      lines.push("Missing size/mtime evidence fails closed for files and is skipped for directories (a traversal branch is never pruned on unknown stats).");
      return lines;
    },
    patternSources() {
      const out: string[] = [];
      for (const r of [...include, ...exclude]) {
        out.push(...(r.src.includeGlobs ?? []), ...(r.src.excludeGlobs ?? []));
        out.push(...(r.src.includeRegex ?? []).map((x) => `re:${x}`), ...(r.src.excludeRegex ?? []).map((x) => `!re:${x}`));
        out.push(...(r.src.names ?? []).map((x) => `name:${x}`));
        out.push(...(r.src.paths ?? []).map((x) => `path:${x}`));
        out.push(...(r.src.ext ?? []).map((x) => `ext:${x}`));
      }
      return out;
    },
  };
  return self;
}

function msToHuman(ms: number): string {
  const d = ms / 86_400_000;
  if (Number.isInteger(d) && d >= 1) return `${d}d`;
  const h = ms / 3_600_000;
  if (Number.isInteger(h) && h >= 1) return `${h}h`;
  const m = ms / 60_000;
  if (Number.isInteger(m) && m >= 1) return `${m}min`;
  return `${ms} ms`;
}

/* ------------------------------------------------------------------ */
/* Rsync filter-file semantics (the shared pattern ⇄ tool bridge)      */
/* ------------------------------------------------------------------ */

export type RsyncFilterPolarity = "include" | "exclude";

/** One line of rsync filter-rule syntax (also the shape `--exclude-from` files use). */
export interface RsyncFilterLine {
  /**
   * Pattern text, in rsync's own grammar: a slash-less pattern is a BASENAME match, a leading
   * `/` anchors to the transfer root (that is what the engine's anchored globs mean, so
   * `paths:` lines keep it), and a trailing `***` means "directory and its contents". Patterns
   * are NOT re-anchored — see `globToRsyncPattern()`. A regex rule keeps its raw
   * JS source here and the emitters wrap it as `regex /source/`.
   */
  pattern: string;
  polarity: RsyncFilterPolarity;
  /** true when the source selector was a regex (rsync needs the `regex //` filter rule). */
  viaRegex: boolean;
  /** 0-based index into `spec.include` / `spec.exclude`, for stable test assertions. */
  ruleIndex: number;
  /** Which list the source rule came from. */
  ruleList: "include" | "exclude";
  /**
   * true for the rule's own carve-out (`excludeGlobs` / `excludeRegex` on the rule). Those
   * lines are emitted immediately BEFORE the rule's positive lines — see the ordering note on
   * `specToRsyncFilterLines()`.
   */
  carveOut: boolean;
  /** true for the synthetic "allow every directory" traversal line (transport order only). */
  traversal?: boolean;
}

/**
 * The single line that makes a SELECTIVE include set work in rsync's one-pass,
 * first-match-wins filter language.
 * *
 * rsync decides about a DIRECTORY and about a FILE with the same ordered list, and it never
 * descends into a directory its list rejects. A set of file patterns like
 * "include every file ending .conf" therefore copies NOTHING: no directory on the way down
 * matches the pattern, so
 * the tree is pruned at the root (verified against rsync 3.5.2, and the man page's own
 * examples carry a directory-allow line for exactly this reason). Because a pattern with no
 * slash in it is a BASENAME pattern in rsync too, "star-slash" (basename wildcard,
 * directory-only because of
 * the trailing slash) admits every directory at every depth while staying a single,
 * readable line. It must come AFTER the dotfile and exclude negatives — otherwise it would
 * re-open exactly the trees those negatives exist to close — and BEFORE the file positives.
 */
export const RSYNC_TRAVERSAL_ALLOW_LINE: RsyncFilterLine = {
  pattern: "*/",
  polarity: "include",
  viaRegex: false,
  ruleIndex: -1,
  ruleList: "include",
  carveOut: false,
  traversal: true,
};

/**
 * THE single place a spec becomes rsync pattern text. The backup job uses it for
 * `--exclude-from` files, the preview endpoint uses it for explanation, and
 * `file-transfer-cmd.ts` uses it for `--include=`/`--exclude=` arguments — so all three agree
 * with `compileFilter()` by construction (addendum §8: "one filter engine, three consumers").
 * *
 * ORDER (asserted by golden tests; rsync is first-match-wins, so order IS semantics):
 *   1. every line of every `exclude` rule, in spec order — inside a rule its carve-out lines
 *      (`+ …`) come first, then the lines that exclude it;
 *   2. every line of every `include` rule, in spec order — again carve-out (`- …`) first, then
 *      the lines that allow it;
 *   3. a trailing `- *` when the include set is selective (`hasSelectiveInclude`).
 * *
 * Negatives globally first is a deliberate, documented deviation from the slice brief's
 * "`--include` before `--exclude`" wording: rsync stops at the FIRST match, so any include
 * placed before an exclude would silently copy files the engine (where "exclusion wins over
 * inclusion") rejects. The two mandates in the brief contradict each other; the engine's
 * semantics win, because that engine also decides what the preview says will be copied.
 * *
 * One asymmetry cannot be expressed in rsync's single ordered list and is therefore REFUSED by
 * `rsyncFilterTranslationSupported()` rather than translated wrongly: a carve-out on a
 * top-level `exclude` rule when the include set is selective (rsync's `+` would accept the
 * file outright, while the engine hands it back to the include rules).
 */
export function specToRsyncFilterLines(spec: FilterSpec): RsyncFilterLine[] {
  const lines: RsyncFilterLine[] = [];
  // IMPORTANT: a glob is handed to rsync VERBATIM, because the engine implements rsync's
  // pattern grammar (see the header table) — rewriting it would break parity in both
  // directions. Verified against rsync 3.5.2:
  //   • `*.log`    (no slash) → BASENAME pattern, matches at ANY depth. Prefixing a `/`
  //     here — the obvious "make it absolute" instinct — anchors it to the transfer root and
  //     silently stops matching `var/log/b.log.gz`.
  //   • `**/x` matches at the root AND deeper, while `/**/x` requires at least one directory:
  //     another reason not to add a leading slash.
  //   • a leading `/` (or any internal `/`) anchors, exactly as in the engine.
  const emit = (rule: FileFilterRule, polarity: RsyncFilterPolarity, ruleList: "include" | "exclude", ruleIndex: number) => {
    // `carve` is the polarity that neutralises this rule; `main` is the polarity that applies it.
    const carve: RsyncFilterPolarity = polarity === "include" ? "exclude" : "include";
    const push = (pattern: string, pol: RsyncFilterPolarity, viaRegex: boolean, carveOut: boolean) =>
      lines.push({ pattern, polarity: pol, viaRegex, ruleIndex, ruleList, carveOut });

    for (const g of rule.excludeGlobs ?? []) push(g, carve, false, true);
    for (const r of rule.excludeRegex ?? []) push(r, carve, true, true);

    for (const g of rule.includeGlobs ?? []) push(g, polarity, false, false);
    for (const p of rule.paths ?? []) push(p, polarity, false, false);
    for (const e of rule.ext ?? []) push(`**/*.${e}`, polarity, false, false);
    for (const n of rule.names ?? []) push(`**/${n}`, polarity, false, false);
    for (const r of rule.includeRegex ?? []) push(r, polarity, true, false);
  };
  // Dotfiles first, from the top of the tree: this is the engine's `excludesHidden` default
  // made visible. It must precede every `+` line because rsync is first-match-wins and the
  // engine drops a dotfile before any include rule can claim it. (rsync's `*` DOES match a
  // leading dot — unlike a shell — so when a rule asks for `hidden: "include"` no line is
  // emitted here at all and dotfiles flow through, again exactly like the engine.)
  if (specExcludesHidden(spec)) {
    // NOT `/.*`: a leading slash anchors the pattern to the transfer root, hiding only
    // top-level dotfiles while `etc/.shadow.conf` sails through. `**/.*` has a slash so rsync
    // anchors it, and its `**` covers every depth INCLUDING the root itself. Verified against
    // rsync 3.5.2 — as was `.*`, which behaves identically. One line is enough because rsync
    // never descends into an excluded directory, so the name excludes its whole subtree.
    lines.push({ pattern: "**/.*", polarity: "exclude", viaRegex: false, ruleIndex: -1, ruleList: "exclude", carveOut: false });
  }
  spec.exclude.forEach((rule, i) => emit(rule, "exclude", "exclude", i));
  spec.include.forEach((rule, i) => emit(rule, "include", "include", i));
  return lines;
}

/**
 * The SAME lines as `specToRsyncFilterLines()`, ordered for a first-match-wins tool:
 *   1. dotfile negatives (when the spec is non-empty and did not ask for hidden files),
 *   2. every negative (top-level `exclude` rules, then the include rules' carve-outs),
 *   3. the traversal allow line ("any directory", via RSYNC_TRAVERSAL_ALLOW_LINE) when
 *      `recursive`,
 *   4. the include rules' positive lines, in spec order,
 *   5. the `- *` sentinel when the include set is selective.
 *
 * This is what `filterToRsyncArgs()` and `rsyncFilterFileContents()` emit, so the argument
 * form and the `--exclude-from` file cannot drift apart, and so a job that wants to explain
 * "why did rsync skip this file?" walks the same list rsync walked. Partitioning is stable:
 * lines keep their relative order inside each group, which keeps per-rule grouping intact.
 */
export function rsyncTransportFilterLines(spec: FilterSpec, opts: { recursive: boolean }): RsyncFilterLine[] {
  const all = specToRsyncFilterLines(spec);
  const dot = all.filter((l) => l.ruleIndex === -1);
  const negatives = all.filter((l) => l.ruleList === "exclude" && l.ruleIndex !== -1);
  const carve = all.filter((l) => l.carveOut);
  const positives = all.filter((l) => l.ruleList === "include" && !l.carveOut && l.polarity === "include");
  const out = [...dot, ...negatives, ...carve];
  if (opts.recursive && (positives.length > 0 || hasSelectiveInclude(spec))) out.push(RSYNC_TRAVERSAL_ALLOW_LINE);
  out.push(...positives);
  return out;
}

/** Escape `\` and `/` so a JS regex source fits rsync's `regex //` filter rule. */
function rsyncRegexLiteral(src: string): string {
  return `regex /${src.replace(/\\/g, "\\\\").replace(/\//g, "\\/")}/`;
}

/**
 * Shapes that cannot be transported to rsync's single first-match-wins list (see the long note
 * above). An empty `unsupported` list means the emitted lines agree with `compileFilter()`.
 */
export function rsyncFilterTranslationSupported(spec: FilterSpec): { ok: boolean; unsupported: string[] } {
  const unsupported: string[] = [];
  // 1. A rule that mixes selector GROUPS is an AND in the engine (`glob AND extension`), but
 //    rsync's list can only ever be a UNION of patterns. Translating it would silently widen
 //    the copy set, so the generators refuse and point at the mode that can express it.
  for (const [list, rules] of [["include", spec.include], ["exclude", spec.exclude]] as const) {
    for (const [i, r] of rules.entries()) {
      const groups = [
        (r.includeGlobs?.length ?? 0) > 0,
        (r.includeRegex?.length ?? 0) > 0,
        (r.ext?.length ?? 0) + (r.names?.length ?? 0) + (r.paths?.length ?? 0) > 0,
      ].filter(Boolean).length;
      if (groups >= 2) {
        unsupported.push(
          `filters.${list}[${i}] combines ${groups} selector groups, which the engine ANDs; rsync's --include/--exclude list is a UNION and would copy a superset. Split it into one rule per group for OR semantics, or generate the list with filterStyle: "files-from" for AND.`,
        );
      }
      // 2. rsync's filter grammar has no notion of file kind. `type: ["file"]` is the safe
      //    default (an included DIRECTORY is implied by the traversal line either way, and
      //    empty ones are pruned by -m), but anything else changes which bytes move.
      if (r.type && (!r.type.includes("file") || r.type.includes("symlink"))) {
        unsupported.push(
          `filters.${list}[${i}] gates on type ${JSON.stringify(r.type)}; rsync filter rules cannot match a file KIND (symlinks are decided by -l, directories by the traversal line). Drop the type filter or use filterStyle: "files-from".`,
        );
      }
      if (r.minDepth !== undefined || r.maxDepth !== undefined) {
        unsupported.push(`filters.${list}[${i}] uses depth bounds, which rsync filter rules cannot express (use filterStyle: "files-from", where find(1) supplies -mindepth/-maxdepth).`);
      }
      // Same class of gap as depth: rsync's filter language matches PATHS only. There is no
      // --max-size and no --older-than in a filter rule (the transfer options with similar names
      // do something else entirely: --max-size is not a filter, --modify-window is a tolerance).
      // Without this check a caller who forces filterStyle: "args" would get a command that
      // copies files the engine had excluded — the exact silent-wrong-set failure this module
      // exists to prevent. `specNeedsFileList()` is the predicate the "auto" path uses.
      if (r.minBytes !== undefined || r.maxBytes !== undefined) {
        unsupported.push(`filters.${list}[${i}] uses size bounds, which rsync filter rules cannot express (use filterStyle: "files-from", where find(1) supplies -size, or run the transfer and prune afterwards).`);
      }
      if (r.olderThanMs !== undefined || r.newerThanMs !== undefined) {
        unsupported.push(`filters.${list}[${i}] uses age bounds, which rsync filter rules cannot express (use filterStyle: "files-from", where find(1) supplies -mtime +N; rsync's --modify-window is a clock-skew tolerance, not an age filter).`);
      }
    }
  }
  for (const [list, rules] of [["include", spec.include], ["exclude", spec.exclude]] as const) {
    for (const [i, r] of rules.entries()) {
      if (r.includeRegex?.length || r.excludeRegex?.length) {
        unsupported.push(`filters.${list}[${i}] uses a regex: rsync's "regex" filter rule is matched against the WHOLE path with case-sensitive ERE, so it cannot reproduce the engine's partial, case-insensitive match — generate the list with filterStyle: "files-from" (and grep -iE there) or pick rclone, which has a compatible native regex rule`);
      }
    }
  }
  if (!specExcludesHidden(spec) && [...spec.include, ...spec.exclude].some((r) => r.hidden === "exclude")) {
    // Some rule wants dotfiles, another refuses them. One ordered list cannot say "dotfiles
    // only for rule 2" (rsync has no negative lookahead), and the engine's answer would
    // differ from rsync's — so the generators refuse instead of emitting a near miss.
    unsupported.push('mixed hidden modes (one rule sets hidden: "include", another hidden: "exclude"): a single rsync --filter list cannot express per-rule dotfile policy');
  }
  if (hasSelectiveInclude(spec)) {
    for (const rule of spec.exclude) {
      if (rule.excludeGlobs?.length || rule.excludeRegex?.length) {
        unsupported.push(
          "carve-out on an exclude rule combined with a selective include set (rsync's `+` would copy those files unconditionally; put the carve-out in the include rule instead)",
        );
        break;
      }
    }
  }
  return { ok: unsupported.length === 0, unsupported };
}

/**
 * One engine glob -> the rsync pattern text the emitters actually pass, with NO other change.
 *
 * The only rewrite is the documented dir-and-contents spelling: rsync's `/etc/**` matches only
 * things BELOW `etc`, while the engine's `/etc/**` matches `etc` itself; rsync spells that
 * `etc***` (man page, "trailing ***"). Everything else travels VERBATIM, on purpose:
 *
 *   - a glob with no slash is a BASENAME pattern in rsync too, so `*.log` must stay `*.log`.
 *     Root-anchoring it to `/*.log` silently turns "every log file anywhere" into "the one log
 *     file at the transfer root" - a wrong file set with no error;
 *   - a leading `/` in the user's glob already means "anchored to the transfer root" (rsync's
 *     own rule), so the engine's meaning and rsync's agree without a rewrite;
 *   - `**` in the middle keeps rsync's cross-slash meaning, which is the engine's meaning.
 *
 * Verified against rsync 3.5.2 in `src/tests/file-filters-rsync-parity.test.ts`.
 */
export function globToRsyncPattern(glob: string): string {
  return subtreeRsyncPat(rootAnchorIfNeeded(glob));
}

/**
 * The engine matches a glob against the WHOLE root-relative path; rsync matches a
 * slash-containing pattern at ANY depth. Verified against rsync 3.5.2:
 *
 *   exclude `d/*.txt`  -> rsync also drops `q/d/b.txt`; the engine keeps it
 *   exclude `/d/*.txt` -> rsync drops only `d/b.txt`   (== the engine)
 *   exclude `a/b`      -> rsync also drops `x/a/b`
 *
 * So a pattern whose FIRST segment is not a bare double-star (i.e. one the engine therefore
 * pins to the root) gets the anchor rsync needs. A pattern that starts with a double-star
 * segment is left alone: that form already matches at the root in rsync, and prefixing a slash
 * would require at least one directory and MISS the root-level file — the opposite mistake.
 * A trailing-slash directory pattern is left alone too, because rsync matches those at any
 * depth as well, which is precisely the engine's meaning (verified: a node_modules directory
 * pattern prunes a nested one in both).
 */
function rootAnchorIfNeeded(glob: string): string {
  if (glob.startsWith("/") || !glob.includes("/")) return glob;
  if (glob.endsWith("/")) return glob;
  if (glob.startsWith("**/")) return glob;
  return `/${glob}`;
}

/**
 * Engine semantics for a trailing `/**` are "the directory AND its contents" (see the
 * module header: `/etc/**` matches `/etc` itself). rsync's `/etc/**` matches only things
 * BELOW etc, and its man page spells dir-and-contents as `X***`. So the trailing component
 * is rewritten whenever `X` is a literal name. It is NOT rewritten when `X` is itself a
 * wildcard (a leading-dot subtree pattern would gain extra stars, which rsync reads
 * differently); in that case the
 * pattern already covers the directory through the wildcard, and callers exclude the
 * directory name instead of its contents.
 */
function subtreeRsyncPat(p: string): string {
  const m = /^(.*)\/([^/]+)\/\*\*$/.exec(p);
  if (!m) return p;
  const seg = m[2]!;
  if (/[*?[\\]]/.test(seg)) return p;
  return `${m[1]}/${seg}***`;
}

/**
 * true when the compiled set would exclude dotfiles, i.e. no rule anywhere asks for
 * hidden files (the same rule `compileFilter()` applies). The command module needs it
 * to decide whether to emit `--exclude='.*'`-style lines: rsync copies dotfiles by
 * default, so the engine's default has to be MADE visible in the command.
 */
export function specExcludesHidden(spec: FilterSpec): boolean {
  if (isEmptySpec(spec)) return false; // "no filtering at all" does not mean "no dotfiles"
  return ![...spec.include, ...spec.exclude].some((r) => r.hidden === "include");
}

/**
 * true when the spec contains something rsync's filter grammar cannot express at all —
 * a size bound, an age bound, a depth bound, a type gate, or a regex. Those need the
 * `find … -printf '%P\0' | sort -z > list` + `rsync --files-from=list` pair, which is
 * the honest answer; pretending with `--exclude` would copy the wrong set.
 */
export function specNeedsFileList(spec: FilterSpec): boolean {
  for (const r of [...spec.include, ...spec.exclude]) {
    if (r.minBytes !== undefined || r.maxBytes !== undefined) return true;
    if (r.olderThanMs !== undefined || r.newerThanMs !== undefined) return true;
    if (r.minDepth !== undefined || r.maxDepth !== undefined) return true;
    if (r.includeRegex?.length || r.excludeRegex?.length) return true;
  }
  return false;
}

/**
 * `type` deliberately does NOT trigger `specNeedsFileList()`: rsync expresses "regular
 * files only" by not being given `-l` (which is the only flag that copies symlinks), so a
 * type-only spec still fits in one command. This answers "may the generator pass -l?".
 * A spec is only "symlink-wanting" when nothing in it asks for files-only or dirs-only —
 * the conservative reading, because copying a symlink tree into a destination that then
 * follows it is the destructive surprise.
 */
export function specCopiesSymlinks(spec: FilterSpec): boolean {
  for (const r of [...spec.include, ...spec.exclude]) {
    if (r.type !== undefined && !r.type.includes("symlink")) return false;
  }
  return true;
}

/** true = at least one include rule names files, so everything else must be excluded. */
export function hasSelectiveInclude(spec: FilterSpec): boolean {
  return spec.include.some(hasPositiveSelector);
}

export function isEmptySpec(spec: FilterSpec): boolean {
  return spec.include.length === 0 && spec.exclude.length === 0;
}

/* ------------------------------------------------------------------ */
/* Quoting seam                                                        */
/* ------------------------------------------------------------------ */

/**
 * POSIX single-quote quoter (see `file-transfer-cmd.ts` `shellQuotePosix`). The
 * command module binds its implementation at import time so exactly one routine
 * exists; if it has not been bound yet (this module used standalone), the
 * byte-identical fallback runs. Never throws, never leaves a quote unbalanced.
 */
type QuoteFn = (value: string) => string;

function posixQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

let quotePosix: QuoteFn = posixQuote;

/** Bind the canonical quoter; `file-transfer-cmd.ts` calls this once at import time. */
export function bindShellQuote(fn: QuoteFn): void {
  if (typeof fn !== "function") throw new TypeError("bindShellQuote expects (value: string) => string");
  quotePosix = fn;
}

export function currentShellQuote(): QuoteFn {
  return quotePosix;
}

/* ------------------------------------------------------------------ */
/* Tool argument emitters                                              */
/* ------------------------------------------------------------------ */

/**
 * One rsync filter-rule body: `+pat` / `-pat`. A regex rule needs `+ regex /…/` WITH a
 * space: rsync parses the characters after the modifier as further single-letter modifiers
 * (`r` is recursion, `e` is ...), so `+regex /x/` dies with "invalid modifier". The space
 * is what tells rsync "the pattern starts here". Verified against rsync 3.5.2.
 */
function filterRuleBody(l: RsyncFilterLine, patternFn: (p: string) => string): string {
  const mod = l.polarity === "include" ? "+" : "-";
  if (l.viaRegex) return `${mod} ${rsyncRegexLiteral(l.pattern)}`;
  return `${mod}${patternFn(l.pattern)}`;
}

/**
 * UNQUOTED rsync filter argument values, in transport order: `--exclude=DOTGLOB`,
 * `--include=DIRGLOB`, `--include=EXTGLOB`, `--exclude=*`. Exposed because two callers need the
 * values rather than shell text — a test that must run the real `rsync` with `execFile`, and a
 * job that wants to log the flags without shell noise. Quote them with
 * `file-transfer-cmd.ts`'s `shellQuotePosix()` (or use `filterToRsyncArgs()`).
 * *
 * `opts.recursive` (default true) controls the directory-allow
 * line (RSYNC_TRAVERSAL_ALLOW_LINE): without it, a selective include set matches no directory,
 * rsync never descends, and nothing is copied. See that constant's comment.
 */
export function rsyncFilterArgvValues(spec: FilterSpec, opts?: { recursive?: boolean }): string[] {
  const out: string[] = [];
  for (const l of rsyncTransportFilterLines(spec, { recursive: opts?.recursive ?? true })) {
    if (l.viaRegex) {
      out.push(`--filter=${filterRuleBody(l, (x) => x)}`);
      continue;
    }
    out.push(`--${l.polarity}=${globToRsyncPattern(l.pattern)}`);
  }
  if (hasSelectiveInclude(spec)) out.push("--exclude=*");
  return out;
}

/**
 * rsync filter ARGUMENTS, quoted, in the order documented on `rsyncFilterArgvValues()`.
 * Each entry is one complete `--flag=pattern` token for a POSIX shell; the pattern is quoted
 * inside it, so an include glob containing `;` or a space cannot change the command.
 * *
 * Regex rules travel as `--filter='+ regex /…/'`, but note the honest limit recorded by
 * `rsyncFilterTranslationSupported()`: rsync's regex rule is a case-SENSITIVE WHOLE-path ERE
 * match, which is not the engine's partial case-insensitive JS match. Generators therefore
 * refuse a regex filter in a transfer command (addendum §7: "mtime and regex filters have no
 * rsync option" — the honest answer is the `--files-from` path, or rclone, whose native
 * `--filter "regex …"` rule is equivalent to ours).
 * *
 * Prefer `rsyncFilterFileContents()` + `--exclude-from=` for long filter sets: 40 patterns on
 * one command line are unreadable, can bump into `ARG_MAX`, and cannot carry comments.
 */
export function filterToRsyncArgs(spec: FilterSpec, opts?: { recursive?: boolean }): string[] {
  return rsyncFilterArgvValues(spec, opts).map((v) => quotePosix(v));
}

/**
 * Contents for a generated `--exclude-from=FILE` (rsync filter-rule syntax, first match
 * wins). Ends with a newline, opens with a comment naming its origin, and carries the same
 * traversal line and `- *` sentinel as the argument form. Empty spec → empty string, so a
 * caller can write the file only when there is something to write.
 */
export function rsyncFilterFileContents(spec: FilterSpec, opts?: { recursive?: boolean }): string {
  const lines = rsyncTransportFilterLines(spec, { recursive: opts?.recursive ?? true });
  if (lines.length === 0) return "";
  // File rules use the spaced modifier form (`- /node_modules/`): identical meaning, easier to
  // read, and it removes any doubt about where the pattern starts.
  const body = lines.map((l) => filterRuleBody(l, (p) => ` ${globToRsyncPattern(p)}`));
  if (hasSelectiveInclude(spec)) body.push("- *");
  return [
    "# RackMap generated filter rules — FIRST MATCH WINS (do not hand-edit without reading",
    "# docs/file-transfer-commands.md: negatives are listed before positives on purpose).",
    ...body,
    "",
  ].join("\n");
}

/* ------------------------------------------------------------------ */
/* tar                                                                 */
/* ------------------------------------------------------------------ */

/**
 * tar(1) can only EXCLUDE (`--exclude`); there is no include option and no size, age, depth,
 * type or regex selector. `ok: false` means the command generator must refuse rather than emit
 * a pipe that quietly copies the whole tree — the failure this slice exists to prevent.
 */
export function tarArgsSupported(spec: FilterSpec): { ok: boolean; unsupported: string[] } {
  const unsupported: string[] = [];
  if (hasSelectiveInclude(spec)) unsupported.push("selective include set (tar has no --include: use --files-from, or rsync)");
  for (const r of [...spec.include, ...spec.exclude]) {
    if (r.includeRegex?.length || r.excludeRegex?.length) unsupported.push("regex (--exclude takes globs only)");
    if (r.minBytes !== undefined || r.maxBytes !== undefined) unsupported.push("size bounds (tar has no size selector)");
    if (r.olderThanMs !== undefined || r.newerThanMs !== undefined) unsupported.push("age bounds (tar has no time selector; use find)");
    if (r.minDepth !== undefined || r.maxDepth !== undefined) unsupported.push("depth bounds (tar has no depth selector)");
    if (r.type) unsupported.push("type filtering (tar --exclude matches names, not kinds)");
    for (const g of [...(r.includeGlobs ?? []), ...(r.excludeGlobs ?? [])]) {
      if (g.includes("{")) unsupported.push("brace sets (tar patterns have no {})");
      if (/\[\[?\]/.test(g) === false && /[[\]]/.test(g)) unsupported.push("character classes (tar --exclude uses fnmatch without wildmat classes on some platforms)");
    }
  }
  if (!specExcludesHidden(spec) && [...spec.include, ...spec.exclude].some((r) => r.hidden === "exclude")) {
    unsupported.push('mixed hidden modes (one rule asks for dotfiles, another refuses them): tar takes one --exclude list and cannot do per-rule dotfile policy');
  }
  return { ok: unsupported.length === 0, unsupported: [...new Set(unsupported)] };
}

/** Raw `tar --exclude` PATTERNS (no flag prefix), negatives only, in transport order. */
export function tarFilterArgvValues(spec: FilterSpec): string[] {
  const out: string[] = [];
  for (const l of rsyncTransportFilterLines(spec, { recursive: true })) {
    if (l.polarity !== "exclude" || l.viaRegex) continue;
    const p = tarPattern(l.pattern);
    if (p !== "" && !out.includes(p)) out.push(p);
  }
  return out;
}

/**
 * True when any rule was anchored, which tar cannot preserve (see `tarPattern`).
 *
 * "Anchored" is the ENGINE's notion, not the spelling: an explicit leading slash, or any
 * pattern containing a slash that is not written as a leading double-star directory glob, is
 * root-pinned by `compileFilter()` (verified: `d/*.txt` matches only `d/b.txt` in the engine
 * and in rsync with the `/d/*.txt` anchor `globToRsyncPattern()` adds). tar cannot carry that
 * anchor at all — anchoring is the command-level switch `--anchored`, which would apply to
 * every other pattern too — so dropping it makes such a rule match at EVERY depth, i.e. wider.
 * The generator reports this in `caveats` instead of pretending the command is equivalent.
 */
export function tarHasAnchoredPatterns(spec: FilterSpec): boolean {
  return rsyncTransportFilterLines(spec, { recursive: true }).some(
    (l) => l.polarity === "exclude" && (l.pattern.startsWith("/") || (l.pattern.includes("/") && !l.pattern.startsWith("**/") && !l.pattern.endsWith("/"))),
  );
}

/**
 * GNU tar's EXCLUSION grammar, from its manual: exclusion patterns are `--no-anchored` by default
 * (a pattern may start matching at any component boundary) and `--wildcards-match-slash` by
 * default (unlike inclusion patterns such as `--files-from`, where `*` stops at `/`). Together
 * those defaults mean:
 *
 *   - `logs` alone excludes the directory AND its whole subtree, so the engine's dir-and-contents
 *     suffix (`X/**`, `X***`) and a trailing slash are both redundant and get dropped;
 *   - a leading dir-glob (double star then slash) is exactly what `--no-anchored` already does, so it is dropped;
 *   - tar has no `**`, but with wildcards matching slashes a single `*` covers the same ground,
 *     so `**` becomes `*`;
 *   - a LEADING SLASH (the engine's "anchored at the transfer root") has no per-pattern equivalent:
 *     anchoring in tar is a command-level switch (`--anchored`), not a pattern property. Dropping
 *     it makes such a rule match at every depth, i.e. BROADER. `tarHasAnchoredPatterns()` reports
 *     the case and the generator states it in `caveats` instead of pretending it is equivalent.
 *
 * This is a documented approximation, not an equivalence claim: read the printed patterns.
 */
export function tarPattern(pattern: string): string {
  let p = pattern.replace(/^\//, "");
  if (p.endsWith("***")) p = p.slice(0, -3);
  else if (p.endsWith("/**")) p = p.slice(0, -3);
  else if (p.endsWith("/")) p = p.slice(0, -1);
  // A leading dir-glob is what GNU tar's default `--no-anchored` gives you for free.
  while (p.startsWith("**/")) p = p.slice(3);
  // No `**` in tar: with wildcards matching slashes, one `*` covers "across directories".
  p = p.replace(/\*\*/g, "*");
  return p;
}

function replaceAll(s: string, re: RegExp, sub: string): string {
  return s.replace(re, sub);
}

/* ------------------------------------------------------------------ */
/* rclone                                                              */
/* ------------------------------------------------------------------ */

/**
 * rclone's filter grammar is documented as glob-style with `*` = non-separator run, `**` =
 * crosses separators, `?` = single non-separator, `[!abc]`/`[^abc]` classes, `{a,b}` sets,
 * `{{regexp}}` for RE2, a leading `/` anchoring at the transfer root and an unanchored pattern
 * matching "from a `/` separator or the beginning of the path" — which is a word-for-word match
 * for the grammar this module implements (addendum §8: one engine, three consumers). Patterns
 * are case-SENSITIVE unless `--ignore-case`, like ours. So the translation is verbatim, with two
 * real differences handled explicitly:
 *
 *   1. rclone has no `X***`. "The directory AND its contents" becomes TWO rules (`X`, `X/**`),
 *      and a directory-only `X/` becomes `X` plus `X/**` for the traversal effect.
 *   2. rclone evaluates a pattern against FILES as well as directories but does not "prune" the
 *      way rsync does, so a dotfile subtree needs both the element rule and a contents rule.
 *
 * Regex: rclone is the only tool here whose native regex rule can express the engine's
 * semantics: rclone documents `{{regexp}}` becoming `(^|/)(regexp)$` and `/{{regexp}}` becoming
 * `^(regexp)$`, so the anchored form reproduces the engine's whole-path, case-insensitive match
 * — provided the source is RE2-compatible. `rcloneRegexDenial()`
 * refuses what Go's RE2 lacks (lookarounds, backreferences) and what would break the wrapping.
 * RE2 is also linear-time, so the heuristic ReDoS screen at parse time is a belt-and-braces
 * matter here rather than the only defence.
 */
export interface RcloneFilterRule {
  /** `+` include, `-` exclude (rclone's `--filter` modifier). */
  mod: "+" | "-";
  pattern: string;
  viaRegex: boolean;
}

/** Refusals for the rclone translation. Empty = the rules below agree with the engine. */
export function rcloneArgsSupported(spec: FilterSpec): { ok: boolean; unsupported: string[] } {
  const unsupported: string[] = [];
  for (const [list, rules] of [["include", spec.include], ["exclude", spec.exclude]] as const) {
    for (const [i, r] of rules.entries()) {
      if (r.minBytes !== undefined || r.maxBytes !== undefined) unsupported.push(`filters.${list}[${i}] size bounds (rclone --min-size/--max-size are GLOBAL, not per-rule: use two transfers or --files-from)`);
      if (r.olderThanMs !== undefined || r.newerThanMs !== undefined) unsupported.push(`filters.${list}[${i}] age bounds (rclone --min-age/--max-age are global, not per-rule, and measured against rclone's own clock)`);
      if (r.minDepth !== undefined || r.maxDepth !== undefined) unsupported.push(`filters.${list}[${i}] depth bounds (rclone has -mindepth/-maxdepth only in find, not in filters)`);
      if (r.type && !r.type.includes("file")) unsupported.push(`filters.${list}[${i}] type ${JSON.stringify(r.type)} (object storage has no kinds; rclone --links/--skip-links is global)`);
      for (const src of [...(r.includeRegex ?? []), ...(r.excludeRegex ?? [])]) {
        const why = rcloneRegexDenial(src);
        if (why) unsupported.push(`filters.${list}[${i}] regex ${why}`);
      }
    }
  }
  if (!specExcludesHidden(spec) && [...spec.include, ...spec.exclude].some((r) => r.hidden === "exclude")) {
    unsupported.push('mixed hidden modes (one rule asks for dotfiles, another refuses them): rclone takes one filter list, and the engine\'s per-rule dotfile policy would be lost');
  }
  return { ok: unsupported.length === 0, unsupported: [...new Set(unsupported)] };
}

/** Why a regex source cannot ride on rclone's `{{…}}` rule, or `null` when it can. */
export function rcloneRegexDenial(src: string): string | null {
  if (src.includes("}}")) return "contains }}, which ends rclone's {{…}} rule early";
  if (/\(\?[=!<]/.test(src)) return "uses a lookaround, which Go's RE2 (rclone's engine) does not implement";
  if (/\\\d/.test(src)) return "uses a backreference, which RE2 does not implement";
  return null;
}

/**
 * One engine pattern → the rclone pattern(s) that mean the same thing.
 *
 * rclone's grammar is a superset of ours (see the block comment above), so this is nearly the
 * identity function. The cases worth naming, both read off rclone's own documented pattern
 * table (`dir/**` matches `/dir/anyfile` and `/subdir/dir/subsubdir/anyfile`):
 *
 *   - `X***` / `X/**` mean "the directory AND everything below it" for the engine. rclone has
 *     no `***`, and `X/**` covers everything below `X`; on a bucket the directory itself is not
 *     an object, but on a DIRECTORY remote it is a real entry the engine also matches, so both
 *     forms are emitted. Same polarity, so the extra line cannot change any verdict - it can
 *     only make a subtree rule reach the directory entry too.
 *   - a trailing slash means "directories only" for the engine; rclone has no such marker, so
 *     the slash is dropped and the contents form added (rclone applies file rules to
 *     directories as well, and `X` alone would also match a FILE named X - accepted, stated in
 *     the command's caveats, because object storage has no directory entries to protect).
 */
export function rclonePatterns(pattern: string): string[] {
  const subtree = pattern.endsWith("***") ? `${pattern.slice(0, -3)}/**` : pattern;
  if (subtree.endsWith("/**")) {
    const base = subtree.slice(0, -3);
    return /[**?[\]{}]/.test(base.split("/").pop() ?? "") ? [subtree] : [base, subtree];
  }
  if (subtree.endsWith("/")) {
    const base = subtree.slice(0, -1);
    return [base, `${base}/**`];
  }
  return [subtree];
}

/** Engine rules → the ordered `--filter` list rclone should receive. */
export function rcloneFilterRules(spec: FilterSpec): RcloneFilterRule[] {
  const out: RcloneFilterRule[] = [];
  for (const l of rsyncTransportFilterLines(spec, { recursive: true })) {
    // The rsync "any directory" traversal line is rsync-specific machinery: rclone applies its
    // rules to FILES and derives its own directory rules from the same list, so copying that
    // line over would ADD `+ *` — i.e. include the entire tree — to a command that is supposed
    // to be a whitelist. Skipping it is required for correctness, not cosmetic.
    if (l.traversal === true) continue;
    const mod: "+" | "-" = l.polarity === "include" ? "+" : "-";
    if (l.viaRegex) {
      // `/{(?i)…}}` → `^(?i)…$` over the whole relative path: the engine's partial
      // case-insensitive match, transcribed. Anchoring is what makes it equivalent, not decoration.
      out.push({ mod, pattern: `/{{(?i)${l.pattern}}}`, viaRegex: true });
      continue;
    }
    for (const p of rclonePatterns(l.pattern)) out.push({ mod, pattern: p, viaRegex: false });
  }
  return out;
}

/**
 * UNQUOTED `--filter=…` values for rclone, in transport order.
 *
 * ONE `--filter` flag per rule and NO `--include`/`--exclude` flags at all: rclone's own
 * documentation says mixing the two families "might not be what you expect", because every
 * `--include` is hoisted above every `--exclude` regardless of the order typed — which would
 * silently reorder the engine's list. `--filter` is the only family whose order is honoured.
 *
 * The catch-all is explicit: rclone implies `- **` for `--include`, but NOT for a `+` rule given
 * via `--filter`, so without this line a whitelist would upload the whole tree.
 *
 * A pattern whose first character rclone could read as syntax (`-`, `+`, `!`, `#`, `;`, a space)
 * uses the spaced `- <pattern>` form, which rclone trims and takes literally.
 */
export function rcloneFilterArgvValues(spec: FilterSpec): string[] {
  const needsSpace = (p: string): boolean => /^[-+!#;\s{]/.test(p) && !p.startsWith("{");
  const out = rcloneFilterRules(spec).map((r) => `--filter=${r.mod}${needsSpace(r.pattern) ? " " : ""}${r.pattern}`);
  if (hasSelectiveInclude(spec)) out.push("--filter=- *");
  return out;
}

/** rclone options that are global flags rather than filter rules. */
export interface RcloneGlobalFlags {
  flags: string[];
  notes: string[];
}

/**
 * `--transfers`, `--bwlimit`, `--checksum`, `--ignore-existing`, `--link`, `--dry-run`: global
 * flags, assembled in one place with the wording that explains each.
 *
 * The unit trap, straight from rclone's own manual: "Note that the units are Byte/s, not bit/s" —
 * and its `k`/`M` suffixes are BINARY (the docs convert 5 Mbit/s to `--bwlimit 0.625M`, i.e. KiB
 * and MiB). RackMap's contract, like rsync's `--bwlimit`, is kilobytes/s of 1024 bytes. So the
 * emitted value is `kB/s x 1024` written as a PLAIN NUMBER of bytes: no suffix, no doubt about
 * 1000 vs 1024, and no 8x incident for whoever reads it next.
 */
export function rcloneGlobalFlags(input: {
  checksum?: boolean;
  bandwidthKbps?: number;
  concurrency?: number;
  dryRun?: boolean;
  hardLinks?: boolean;
  ignoreExisting?: boolean;
  compressWire?: boolean;
}): RcloneGlobalFlags {
  const flags: string[] = [];
  const notes: string[] = [];
  if (input.checksum) {
    flags.push("--checksum");
    notes.push("--checksum compares hashes instead of size+mtime: exact, but rclone then reads BOTH sides completely. If the real problem is two clocks that disagree, prefer the default test plus a size check (--size-only exists for the opposite trade).");
  }
  if (input.bandwidthKbps !== undefined) {
    const bytesPerSec = input.bandwidthKbps * 1024;
    flags.push(`--bwlimit=${bytesPerSec}`);
    notes.push(`--bwlimit=${bytesPerSec} is plain BYTES/s: rclone documents its units as "Byte/s, not bit/s", and its k/M suffixes are binary (KiB/MiB), so a suffix would invite a 1000-vs-1024 mistake on top of the bit/byte one. RackMap's unit is kB/s of 1024 bytes, the same as rsync's --bwlimit: ${input.bandwidthKbps} x 1024. With --transfers > 1 this is the cap for the whole process, which is what a cap is for.`);
  }
  if (input.concurrency !== undefined) {
    flags.push(`--transfers=${input.concurrency}`);
    notes.push(`--transfers=${input.concurrency} files in parallel. -checkers (8 by default) is left alone: it only caps concurrent comparisons, and raising both multiplies the load on the source.`);
  }
  if (input.dryRun) {
    flags.push("--dry-run", "-vv");
    notes.push("--dry-run writes nothing, and -vv is what makes it list the files it would have touched — without -vv a dry run prints almost nothing.");
  }
  if (input.hardLinks) {
    flags.push("--link");
    notes.push("--link copies hard links as links (both ends must support them; on object storage it is meaningless and rclone says so per file).");
  }
  if (input.ignoreExisting) {
    flags.push("--ignore-existing");
    notes.push("--ignore-existing skips any destination file that EXISTS, identical or not — that is 'never overwrite', not 'sync'. It pairs with the `copy` verb this generator uses, never with `sync`.");
  }
  if (input.compressWire) {
    notes.push("Nothing was emitted for compressWire: rclone has no wire-compression flag (http/S3 transports are TLS, and rclone's compression flags are per-backend archive options, not a generic pipe).");
  }
  return { flags, notes };
}

/* ------------------------------------------------------------------ */
/* aws s3                                                              */
/* ------------------------------------------------------------------ */

/**
 * How `aws s3 cp/sync` really filters, transcribed from the CLI reference ("Use of Exclude and
 * Include Filters"), because every one of these differs from rsync and the differences are the
 * sort that copies the wrong files quietly:
 *
 *   - Supported wildcards are `*` (matches EVERYTHING — including `/`), `?` (one character),
 *     `[sequence]` and `[!sequence]`. There is no `**`: since `*` already crosses separators,
 *     `**` and `*` are the same thing there.
 *   - A pattern is evaluated **with the source directory prepended**, against the whole path of
 *     each file. `--exclude ".git/*"` in a sync of `/tmp/foo` therefore matches
 *     `/tmp/foo/.git/config`. The upshot: a pattern is effectively ANCHORED at the transfer
 *     root, which is the opposite of rsync's basename semantics — bare `logs` there means only
 *     `<src>/logs`, not "any `logs` at any depth". `globToAwsPatterns()` adds the missing
 *     `STAR/`-prefixed form for every unanchored engine pattern.
 *   - **Later filters take precedence over earlier ones** ("the filters that appear later in the
 *     command take precedence"), which is rsync's rule backwards. Emitting the engine's list in
 *     order would invert every carve-out. `awsS3FilterArgvValues()` therefore REVERSES it, and
 *     that single `reverse()` is the difference between a correct command and a wrong one.
 *   - By default everything is included, and `--include` only re-includes something an earlier
 *     `--exclude` matched, so a whitelist MUST start with `--exclude "*"` (the reversed engine
 *     list already ends that way).
 *   - `sync` deletes at the destination only with `--delete`; the generator prefers `cp
 *     --recursive` and says why.
 *   - No size, age, depth, type or regex selection at all.
 */
export function awsS3ArgsSupported(spec: FilterSpec): { ok: boolean; unsupported: string[] } {
  const unsupported: string[] = [];
  for (const [list, rules] of [["include", spec.include], ["exclude", spec.exclude]] as const) {
    for (const [i, r] of rules.entries()) {
      if (r.includeRegex?.length || r.excludeRegex?.length) unsupported.push(`filters.${list}[${i}] regex (aws s3 has no regex filter — use rclone, whose {{…}} rule matches ours)`);
      if (r.minBytes !== undefined || r.maxBytes !== undefined) unsupported.push(`filters.${list}[${i}] size bounds (aws s3 has no size filter)`);
      if (r.olderThanMs !== undefined || r.newerThanMs !== undefined) unsupported.push(`filters.${list}[${i}] age bounds (aws s3 has no time filter)`);
      if (r.minDepth !== undefined || r.maxDepth !== undefined) unsupported.push(`filters.${list}[${i}] depth bounds (aws s3 has no depth filter)`);
      if (r.type && !r.type.includes("file")) unsupported.push(`filters.${list}[${i}] type ${JSON.stringify(r.type)} (S3 keys have no kinds)`);
      for (const g of [...(r.includeGlobs ?? []), ...(r.excludeGlobs ?? [])]) {
        if (g.includes("{")) unsupported.push(`filters.${list}[${i}] pattern "${g}" uses a {a,b} set (aws s3 has no alternates — give one pattern per alternative)`);
        const unsafe = awsGlobWideningDenial(g);
        if (unsafe) unsupported.push(`filters.${list}[${i}] pattern "${g}" ${unsafe}`);
      }
    }
  }
  if (!specExcludesHidden(spec) && [...spec.include, ...spec.exclude].some((r) => r.hidden === "exclude")) {
    unsupported.push('mixed hidden modes (one rule asks for dotfiles, another refuses them): one --include/--exclude list cannot carry per-rule dotfile policy');
  }
  return { ok: unsupported.length === 0, unsupported: [...new Set(unsupported)] };
}

/**
 * One engine pattern → the list of `aws s3` patterns that mean the same thing.
 *
 * Two facts about the CLI decide the whole translation (see the long comment above
 * `awsS3ArgsSupported()`): a pattern is tested as `SOURCE_DIR/pattern` against each file's whole
 * path, and its single wildcard matches `/` as well as any other character. Because `SOURCE_DIR`
 * is always a real path containing slashes, a pattern prefixed with "any-then-separator" matches
 * the transfer root AND every level below it — which is precisely what "unanchored" means in this
 * engine. That one observation produces the whole mapping:
 *
 *   - an extension pattern (`star-dot-ext`), with or without a leading dir-glob, keeps its form,
 *     because its FIRST element already contains a wildcard and therefore spans separators on its
 *     own;
 *   - a pattern whose first element is literal (`secrets`, `tmp`, a leading dir-glob followed by
 *     a literal name, a dotfile rule) gains that any-then-separator prefix, since the CLI's
 *     implicit source anchoring would otherwise confine it to the root;
 *   - an anchored pattern (`/etc/hosts`) loses its slash and stays exactly where it was: the CLI
 *     anchors at the source directory for free;
 *   - "a directory and its contents" (`X` with a trailing dir-glob or triple star) needs TWO
 *     patterns, the key prefix `X` with a trailing separator plus `X` itself, because S3 has no
 *     directory objects — see the empty-prefix note in the generator's caveats;
 *   - a middle dir-glob (`a` dir-glob `b`) is zero-or-more levels for us, so both the "one or
 *     more" form and the flat form are emitted.
 *
 * One documented relaxation: an anchored dir-glob form that requires at least one directory for
 * the engine also emits the flat form, because the source prefix makes the two hard to separate.
 * That is BROADER by the zero-level case, and `AWS_PATTERN_CAVEATS` says so out loud. Anything the
 * two grammars really cannot reconcile is refused by `awsS3ArgsSupported()` rather than emitted
 * wider.
 */
export function globToAwsPatterns(glob: string): string[] {
  const out: string[] = [];
  const anchored = glob.startsWith("/");
  const push = (raw: string) => {
    // aws has no `**`: since its `*` crosses separators, a doubled star is the same pattern
    // written twice. Normalising keeps the emitted line readable.
    const q = raw.replace(/\*\*/g, "*");
    if (q !== "" && !out.includes(q)) out.push(q);
  };
  // Unanchored: prefix with "anything, then a slash", which the CLI's source-directory anchoring
  // turns into "the root and every depth below it". The prefix is only needed when the pattern
  // cannot absorb the source path on its own, and that is decided by its VERY FIRST character, not
  // by whether it contains a wildcard anywhere:
  //
  //   `*.log`   — starts with a wildcard, and aws' `*` crosses `/`, so it already reaches every
  //               depth from the source directory: prefixing it would only add noise.
  //   `.*`      — contains a wildcard but STARTS with a literal dot, so anchored at the source
  //               directory it hits dotfiles directly in the root and MISSES `root/a/.b`. With the
  //               prefix it means "an element starting with a dot, at any depth": exactly the
  //               engine's `**/.*`, still rejecting `root/a/b`.
  //   `[ab].log`— a character class is literal-leading too, for the same reason.
  const byDepth = (form: string) => {
    push(form);
    // The unanchored case needs its OWN pattern rather than a prefix swap. The docs prepend the
    // source directory to each filter, so the pattern is matched against `SOURCE_DIR/rest`; with
    // `*` crossing separators the two cases are:
    //   rest = `.env`        -> needs the bare form (a `*/` prefix demands a second slash)
    //   rest = `sub/.env`    -> needs the `*/`-prefixed form (the bare form is anchored at the root)
    // Both are therefore emitted for an unanchored pattern, which is exactly the engine's
    // "matches from a `/` boundary or from the root". When the form already STARTS with a star, the
    // prefixed one is redundant: a leading `*` spans the source path and any depth by itself.
    if (!anchored && !form.startsWith("*")) push(`*/${form}`);
  };

  let p = glob.replace(/^\//, "");
  // A leading dir-glob is what "unanchored" means, and `byDepth()` already encodes it.
  while (p.startsWith("**/")) p = p.slice(3);

  if (p.endsWith("***") || p.endsWith("/**")) {
    const base = p.replace(/\*\*\*$/, "").replace(/\/\*\*$/, "");
    byDepth(`${base}/*`);
    // The bare key form names the prefix itself (S3 has real empty-prefix "directory" objects for
    // some gateways, and `--exclude X` must at least reach the key `X`).
    byDepth(base);
    return out;
  }
  if (p.endsWith("/")) {
    const base = p.replace(/\/+$/, "");
    byDepth(`${base}/*`);
    byDepth(base);
    return out;
  }
  if (p.includes("**")) {
    // A middle dir-glob means zero-or-more levels: the "one or more" form and the flat form.
    byDepth(p.replace(/\*\*\//g, "*/"));
    byDepth(p.replace(/\*\*\//g, "").replace(/\/\*\*/g, ""));
    return out;
  }
  byDepth(p);
  return out;
}

/**
 * Why an engine glob CANNOT be translated to `aws s3` without matching MORE than the engine does,
 * or `null` when it can.
 *
 * The asymmetry is entirely about separators. Our `*` stops at `/`; aws' does not. So a wildcard
 * that sits in the MIDDLE of an element (`a*b`) or appears twice in one element (`*a*b`) lets the
 * aws matcher swallow slashes the engine would have refused, and a pattern with a wildcard in a
 * non-final element (a slash-star-slash b) asks for exactly one level where aws will accept any number. Those
 * cannot be fixed by adding patterns — adding can only ever widen the set — so they are refused
 * with a pointer to the tool that can do it. What IS safe:
 *
 *   - at most one `*`, and it must be the FIRST or LAST character of its element:
 *     `*.log` (ends with .log, any element, any depth), `logs*` (starts with logs),
 *     `*-draft` (a star that may swallow whole directories — accepted: the engine's
 *     dir-and-contents extension already covers everything below a matched directory);
 *   - `?` and `[seq]`, which aws documents as single-character wildcards (they cannot cross a
 *     separator because they consume exactly one character, and a `/` would break the literal
 *     match around them the same way it does for us).
 */
export function awsGlobWideningDenial(glob: string): string | null {
  const body = glob.replace(/^\//, "").replace(/\*\*\*$/, "").replace(/\/\*\*$/, "").replace(/\/+$/, "");
  const elements = body.split("**/").join("").split("/");
  for (const el of elements) {
    const stars = (el.match(/\*/g) ?? []).length;
    if (stars === 0) continue;
    if (stars > 1) return `has more than one * in the element "${el}" (aws' * also matches /, so it would match paths in deeper directories too — use rclone, whose grammar matches ours)`;
    if (!el.startsWith("*") && !el.endsWith("*")) return `puts * in the middle of "${el}", which needs exactly-one-element matching (aws' * also matches / and would match a/x/b as well as ab — use rclone or rsync)`;
  }
  // A wildcard in a non-final element: `a/*/b` means one directory level, aws accepts any number.
  const withoutTrailing = elements.slice(0, -1);
  if (withoutTrailing.some((el) => el.includes("*"))) {
    return `has a wildcard in a non-final element, which needs exactly-one-directory-level matching (aws' * also matches /, so it would match deeper paths too — use rclone or rsync)`;
  }
  return null;
}

/** Kept for callers that only want the single-best pattern (see the refusals above). */
export function globToAwsPattern(glob: string): string {
  return globToAwsPatterns(glob)[0]!;
}


/** Caveat lines every generated `aws s3` command carries. */
export const AWS_PATTERN_CAVEATS: readonly string[] = [
  "aws s3 filters are NOT rsync filters: * matches anything INCLUDING /, there is no **, and each pattern is matched against <source-dir>/<pattern> — i.e. effectively anchored at the transfer root. RackMap therefore emits an extra */-prefixed pattern for every unanchored rule; read the patterns, do not assume they match your filter text.",
  "LATER --include/--exclude arguments win in the aws CLI, the opposite of rsync's first-match-wins. The list below is emitted in reversed engine order for exactly that reason — reordering it by hand inverts every carve-out.",
  "S3 has no directories, so a directory-only rule becomes a key-prefix rule and empty directories have no object to exclude; an empty prefix on the destination is left alone, never deleted, by the generated `cp`.",
  "aws s3 has no size, age, depth or regex filter. A filter set needing one is refused here; select objects with `aws s3api list-objects-v2` + a JMESPath query and copy the result, or use rclone.",
  "Both S3 keys and RackMap's engine match case-SENSITIVELY, so a case difference is not a bug — but it is also why the engine's case-insensitive `ext` list becomes one pattern per extension below.",
];

/**
 * `--include`/`--exclude` argument PAIRS (flag then pattern), in the order the AWS CLI needs.
 *
 * REVERSED relative to {@link rsyncTransportFilterLines} because later arguments take precedence
 * there (docs, first bullet of the filter section) while the engine and rsync give precedence to
 * the FIRST match. Everything else — dotfile negatives, per-rule carve-outs next to their rule,
 * the `--exclude "*"` catch-all that turns positives into a whitelist — keeps its relative
 * meaning under the reversal. `--include` never appears without a preceding `--exclude *`
 * because the CLI includes everything by default.
 */
export function awsS3FilterArgvValues(spec: FilterSpec): string[] {
  const pairs: string[] = [];
  // The catch-all goes FIRST in CLI order = LAST in engine order (reversal below).
  if (hasSelectiveInclude(spec)) pairs.push("--exclude", "*");
  for (const l of [...rsyncTransportFilterLines(spec, { recursive: true })].reverse()) {
    if (l.viaRegex) continue; // refused by awsS3ArgsSupported(); never silently dropped in a supported spec
    // The rsync traversal-allow line has no meaning for S3 (no directories) and would translate
    // into an `--include *`-shaped rule that overrides the whitelist. See rcloneFilterRules().
    if (l.traversal === true) continue;
    const flag = `--${l.polarity}`;
    for (const p of globToAwsPatterns(l.pattern)) pairs.push(flag, p);
  }
  return pairs;
}


/** rsync `--files-from` needs the list sorted (man page's own efficiency note). */
export function sortNulDelimitedPaths(list: readonly string[]): string[] {
  return [...list].sort();
}
