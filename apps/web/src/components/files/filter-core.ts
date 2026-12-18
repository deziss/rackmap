/**
 * T5-FM-JOBS filter DRAFT logic — pure, no React (the repo's *-core.ts rule:
 * every decision a dialog renders lives in an importable module so it is
 * testable in the node env; mutate-core.ts / transfer-dialog-core.ts are the
 * neighbours this copies).
 *
 * A "draft" is what the FORM holds: strings exactly as typed. buildSpec()
 * turns it into the FilterSpec JSON that apps/api/src/lib/file-filters.ts
 * parses; specToDraft() reads a stored spec back. Round-tripping is lossless
 * for anything the form can express, and LOSSY CASES ARE REPORTED rather than
 * silently dropped — a weaker filter after a Save is a data-loss bug hiding as
 * a UI edit.
 */

/** The five operator presets FILTER_PRESETS ships (mirrored here as literals:
 *  the engine is server-side; chips only send {preset:"..."} rows). */
export const PRESET_CHOICES = ["config", "logs", "code", "media", "certs"] as const;
export type PresetChoice = (typeof PRESET_CHOICES)[number];

export interface RuleDraft {
  ext: string; // comma separated, no dots
  includeGlobs: string; // newline separated
  excludeGlobs: string;
  includeRegex: string;
  includeHidden: boolean;
}

export interface FilterDraft {
  presets: PresetChoice[];
  include: RuleDraft[];
  exclude: RuleDraft[];
  /** true = include dotfiles (rule-level hidden:"include" or job option). */
  includeHidden: boolean;
  /** Directive rules for the job (maxFiles/maxBytes/onConflict live in options). */
  maxFiles: string;
  maxBytesMb: string;
}

export function emptyRule(): RuleDraft {
  return { ext: "", includeGlobs: "", excludeGlobs: "", includeRegex: "", includeHidden: false };
}

export function emptyDraft(): FilterDraft {
  return { presets: [], include: [], exclude: [emptyRule()], includeHidden: false, maxFiles: "", maxBytesMb: "" };
}

export const splitList = (s: string): string[] =>
  s
    .split(/[\n,]/)
    .map((p) => p.trim())
    .filter(Boolean);

export function ruleFromDraft(d: RuleDraft, excludeSide: boolean): Record<string, unknown> {
  const rule: Record<string, unknown> = {};
  const ext = splitList(d.ext);
  if (ext.length) rule.ext = ext.map((e) => e.replace(/^\.+/, ""));
  const inc = splitList(d.includeGlobs);
  if (inc.length) rule.includeGlobs = inc;
  const exc = splitList(d.excludeGlobs);
  if (exc.length) rule.excludeGlobs = exc;
  const rx = splitList(d.includeRegex);
  if (rx.length) (excludeSide ? (rule.excludeRegex = rx) : (rule.includeRegex = rx));
  if (d.includeHidden) rule.hidden = "include";
  return rule;
}

/** Draft -> the exact JSON the API's parseFilterSpec() consumes. Empty lists
 *  are sent as [] (the spec requires both lists); a fully-empty editor becomes
 *  { include: [], exclude: [] }, which the engine reads as "everything except
 *  dotfiles" — matching the bare preset-less job, not "nothing". */
export function buildSpec(d: FilterDraft): { include: unknown[]; exclude: unknown[] } {
  const include: unknown[] = d.presets.map((p) => ({ preset: p }));
  for (const r of d.include) {
    const rule = ruleFromDraft(r, false);
    if (Object.keys(rule).length) include.push(rule);
  }
  const exclude: unknown[] = [];
  for (const r of d.exclude) {
    const rule = ruleFromDraft(r, true);
    if (Object.keys(rule).length) exclude.push(rule);
  }
  return { include, exclude };
}

function draftFromRule(rule: Record<string, unknown>, excludeSide: boolean): RuleDraft {
  const d = emptyRule();
  if (Array.isArray(rule.ext)) d.ext = (rule.ext as unknown[]).map(String).join(", ");
  if (Array.isArray(rule.includeGlobs)) d.includeGlobs = (rule.includeGlobs as unknown[]).map(String).join("\n");
  if (Array.isArray(rule.excludeGlobs)) d.excludeGlobs = (rule.excludeGlobs as unknown[]).map(String).join("\n");
  const rx = excludeSide ? rule.excludeRegex : rule.includeRegex;
  if (Array.isArray(rx)) d.includeRegex = rx.map(String).join("\n");
  if (rule.hidden === "include") d.includeHidden = true;
  return d;
}

/** Stored spec -> draft. Unknown rule fields are dropped from the DRAFT but
 *  reported so the form can warn instead of pretending nothing changed. */
export function specToDraft(spec: unknown): { draft: FilterDraft; lossy: boolean } {
  const draft = emptyDraft();
  let lossy = false;
  if (!spec || typeof spec !== "object") return { draft, lossy: spec != null };
  const lists = spec as { include?: unknown; exclude?: unknown };
  const walk = (list: unknown[], excludeSide: boolean) => {
    for (const raw of list) {
      if (!raw || typeof raw !== "object") {
        lossy = true;
        continue;
      }
      const rule = raw as Record<string, unknown>;
      if (!excludeSide && typeof rule.preset === "string" && (PRESET_CHOICES as readonly string[]).includes(rule.preset)) {
        // A preset row carries sibling overrides (globs/type/hidden). The chip
        // alone cannot express them — count it as lossy so the user sees the
        // warning instead of saving a weaker filter than the job had.
        const keys = Object.keys(rule);
        if (keys.length !== 1) lossy = true;
        draft.presets.push(rule.preset as PresetChoice);
        continue;
      }
      const known = new Set(["ext", "includeGlobs", "excludeGlobs", "includeRegex", "excludeRegex", "hidden"]);
      if (Object.keys(rule).some((k) => !known.has(k))) lossy = true;
      (excludeSide ? draft.exclude : draft.include).push(draftFromRule(rule, excludeSide));
    }
  };
  if (Array.isArray(lists.include)) walk(lists.include, false);
  if (Array.isArray(lists.exclude)) walk(lists.exclude, true);
  if (!draft.exclude.length) draft.exclude = [emptyRule()];
  if (!draft.include.length && !draft.presets.length && !draft.exclude.some((r) => Object.keys(ruleFromDraft(r, true)).length)) {
    // completely empty spec: show one blank include row so the form has a focus
    draft.include = [emptyRule()];
  }
  return { draft, lossy };
}


/** Compact one-line summary for read-only surfaces (jobs table tooltip). */
export function describeDraft(d: FilterDraft): string {
  const parts: string[] = [];
  if (d.presets.length) parts.push(d.presets.join(", "));
  for (const r of d.include) {
    if (r.ext) parts.push(`ext:${splitList(r.ext).join("|")}`);
    if (r.includeGlobs) parts.push(splitList(r.includeGlobs).join(" "));
    if (r.includeRegex) parts.push(`/${splitList(r.includeRegex).join("/ /")}/`);
  }
  for (const r of d.exclude) {
    if (r.excludeGlobs) parts.push(`!${splitList(r.excludeGlobs).join(" !")}`);
  }
  return parts.join(" · ") || "—";
}
