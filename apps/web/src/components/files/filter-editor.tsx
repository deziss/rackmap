/**
 * T5-FM-JOBS filter editor: UI for the SAME FilterSpec grammar
 * apps/api/src/lib/file-filters.ts parses (and which parseFilterSpec()
 * validates server-side with rule-path errors). The rule fields mirror
 * FileFilterRule one-for-one; anything the form cannot express (timeField,
 * preset-in-row) the form simply never writes.
 *
 * The draft ↔ FilterSpec conversion itself is pure and lives in filter-core.ts
 * (tested there). What this file adds is input state only. specToDraft() flags
 * rules the form cannot express (`lossy`) so the dialog can warn instead of
 * quietly rewriting a stronger stored filter into a weaker one.
 */
import { Plus, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Checkbox } from "@/components/ui/checkbox";
import { useT } from "@/i18n/LangProvider";
import { cn } from "@/lib/utils";
import { emptyRule, PRESET_CHOICES, type FilterDraft, type RuleDraft } from "./filter-core";

export {
  PRESET_CHOICES,
  emptyDraft,
  buildSpec,
  specToDraft,
  describeDraft,
  type PresetChoice,
  type FilterDraft,
  type RuleDraft,
} from "./filter-core";

/* ------------------------------------------------------------------ */

const fieldCls = "h-8 text-xs font-mono";

function RuleRow({ draft, onChange, onRemove, excludeSide }: { draft: RuleDraft; onChange: (d: RuleDraft) => void; onRemove: () => void; excludeSide: boolean }) {
  const t = useT();
  const set = (k: keyof RuleDraft) => (e: React.ChangeEvent<HTMLInputElement | HTMLTextAreaElement>) => onChange({ ...draft, [k]: e.target.value });
  const text = (k: "includeGlobs" | "excludeGlobs" | "includeRegex", key: string) => (
    <div className="grid grid-cols-[7rem_1fr] items-start gap-2">
      <span className="pt-1.5 text-[11px] text-muted-foreground">{t(key)}</span>
      <textarea
        dir="ltr"
        rows={2}
        className={cn(fieldCls, "h-auto w-full rounded-md border border-white/10 bg-transparent px-2 py-1 font-mono text-xs")}
        value={draft[k]}
        onChange={set(k)}
      />
    </div>
  );
  return (
    <div className="space-y-1.5 rounded-md border border-white/10 bg-white/5 p-2">
      <div className="flex items-center gap-2">
        <span className="text-[11px] font-semibold">{t(excludeSide ? "files.jobs_filter_rule_exclude" : "files.jobs_filter_rule_include")}</span>
        <span className="flex-1" />
        <label className="flex items-center gap-1 text-[11px] text-muted-foreground">
          <Checkbox checked={draft.includeHidden} onCheckedChange={(v) => onChange({ ...draft, includeHidden: v === true })} className="h-3.5 w-3.5" />
          {t("files.jobs_filter_hidden")}
        </label>
        <button type="button" className="text-muted-foreground hover:text-foreground" onClick={onRemove} title={t("files.jobs_filter_remove_rule")} aria-label={t("files.jobs_filter_remove_rule")}>
          <X className="h-3.5 w-3.5" />
        </button>
      </div>
      <div className="grid grid-cols-[7rem_1fr] items-center gap-2">
        <span className="text-[11px] text-muted-foreground">{t("files.jobs_filter_ext")}</span>
        <Input dir="ltr" className={fieldCls} placeholder="conf, yaml, txt" value={draft.ext} onChange={set("ext")} />
      </div>
      {text("includeGlobs", "files.jobs_filter_include_globs")}
      {text("excludeGlobs", "files.jobs_filter_exclude_globs")}
      {text("includeRegex", "files.jobs_filter_regex")}
    </div>
  );
}

export function FilterEditor({ draft, onChange }: { draft: FilterDraft; onChange: (d: FilterDraft) => void }) {
  const t = useT();
  const patchInclude = (i: number, d: RuleDraft) => onChange({ ...draft, include: draft.include.map((r, j) => (j === i ? d : r)) });
  const patchExclude = (i: number, d: RuleDraft) => onChange({ ...draft, exclude: draft.exclude.map((r, j) => (j === i ? d : r)) });
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] font-semibold text-muted-foreground">{t("files.jobs_filter_presets")}</span>
        {PRESET_CHOICES.map((p) => {
          const on = draft.presets.includes(p);
          return (
            <button
              key={p}
              type="button"
              aria-pressed={on}
              className={cn(
                "rounded-full border px-2 py-0.5 text-[11px]",
                on ? "border-primary/60 bg-primary/15 text-primary" : "border-white/10 text-muted-foreground hover:bg-white/10",
              )}
              onClick={() => onChange({ ...draft, presets: on ? draft.presets.filter((x) => x !== p) : [...draft.presets, p] })}
            >
              {p}
            </button>
          );
        })}
        {(draft.presets.includes("config") || draft.presets.includes("certs")) && (
          <span className="text-[11px] text-amber-400" title={t("files.jobs_filter_preset_warning")}>
            {t("files.jobs_filter_preset_warning")}
          </span>
        )}
      </div>

      {draft.include.map((r, i) => (
        <RuleRow key={i} draft={r} excludeSide={false} onChange={(d) => patchInclude(i, d)} onRemove={() => onChange({ ...draft, include: draft.include.filter((_, j) => j !== i) })} />
      ))}
      <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={() => onChange({ ...draft, include: [...draft.include, emptyRule()] })}>
        <Plus className="mr-1 h-3.5 w-3.5" />
        {t("files.jobs_filter_add_include")}
      </Button>

      {draft.exclude.map((r, i) => (
        <RuleRow key={i} draft={r} excludeSide onChange={(d) => patchExclude(i, d)} onRemove={() => onChange({ ...draft, exclude: draft.exclude.filter((_, j) => j !== i) })} />
      ))}
      <Button type="button" variant="ghost" size="sm" className="h-7 text-xs" onClick={() => onChange({ ...draft, exclude: [...draft.exclude, emptyRule()] })}>
        <Plus className="mr-1 h-3.5 w-3.5" />
        {t("files.jobs_filter_add_exclude")}
      </Button>
    </div>
  );
}
