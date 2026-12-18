/**
 * i18n core — the locale registry and the `t()` engine (T4-i18n).
 *
 * Deliberately hand-rolled (~150 lines, zero deps) to match the house style:
 * flat dot-namespaced keys, `{name}` interpolation, `_one`/`_other` plural
 * suffixes, and en as the permanent fallback language. The engine is pure
 * (resources are passed in, no global state, no DOM) so it lives in
 * `@inv/shared` and is exercised by the API vitest suite; the React glue
 * (`<LangProvider>`, `useT`) lives in apps/web/src/i18n and wraps it.
 *
 * Key format: `namespace.name` (e.g. `servers_detail.tab_cron`,
 * `common.btn_save`). Keys are flat — no nesting — so a translation file can
 * be diffed and merged by hand and a missing key is obvious in review.
 */

import { z } from "zod";

export const SUPPORTED_LOCALES = ["en", "de", "fr", "hi"] as const;
export type SupportedLocale = (typeof SUPPORTED_LOCALES)[number];

/**
 * Body of `PATCH /api/v1/me/locale`. `null` clears the stored preference.
 * Strict on purpose: a typo like `{ prefered: "de" }` must fail loudly rather
 * than be stripped into a no-op write the UI then shows as "saved".
 */
export const localeSchema = z
  .object({
    locale: z.enum(SUPPORTED_LOCALES).nullable(),
  })
  .strict();
export type LocaleInput = z.infer<typeof localeSchema>;

/** Flat key → string. e.g. `{ "common.btn_save": "Save" }`. */
export type I18nResources = Record<string, string>;

/** Interpolation values. Objects/arrays are JSON-stringified verbatim. */
export type I18nVars = Record<string, string | number | boolean | null | undefined>;

/** The one language every resource set falls back to; also the product default. */
export const DEFAULT_LOCALE: SupportedLocale = "en";

export function isSupportedLocale(v: unknown): v is SupportedLocale {
  return typeof v === "string" && (SUPPORTED_LOCALES as readonly string[]).includes(v);
}

/**
 * Resolve a stored/entered locale tag to a shipped one.
 * Exact match wins; then the primary subtag ("de-AT" → "de", "en-US" → "en");
 * otherwise the fallback (default `en`). `null`/undefined/"" mean "no user
 * preference" and also resolve to the fallback.
 */
export function resolveLocale(
  preferred: string | null | undefined,
  fallback: SupportedLocale = DEFAULT_LOCALE,
): SupportedLocale {
  if (!preferred) return fallback;
  const lower = preferred.toLowerCase();
  if (isSupportedLocale(lower)) return lower;
  const primary = lower.split("-")[0] ?? "";
  if (isSupportedLocale(primary)) return primary;
  return fallback;
}

/**
 * English plural category. Unlike `Intl.PluralRules` this needs no locale
 * data — the `_one`/`_other` convention only exists for English-shaped keys,
 * and every other language simply ships `_other` (which is what `Intl` gives
 * for fr "one" boundaries too, deliberately kept simple).
 */
export function pluralCategory(n: number): "one" | "other" {
  return n === 1 ? "one" : "other";
}

/**
 * `?debugi18n=1` missing-key mode. When enabled, a key that resolves in no
 * language answers `[missing:<locale>:<key>]` so gaps are visible in the UI
 * instead of silently shipping English text under a German label.
 */
export interface TOptions {
  /** Active language. Unknown values resolve via `resolveLocale`. */
  locale?: string | null;
  /** Interpolation variables for `{name}` placeholders. */
  vars?: I18nVars;
  /** Plural count — appends `_one`/`_other` to the key lookup (n === 1 → one). */
  count?: number;
  /** Debug mode: missing keys return a `[missing:...]` marker instead of the key. */
  debug?: boolean;
}

/**
 * Build a `t()` bound to a resource set.
 *
 * `resources[locale]` is layered over `resources["en"]` key-by-key: a key the
 * active language does not carry falls through to English; a key no language
 * carries returns the key itself (or a debug marker).
 */
export function createTranslate(
  resources: Record<string, I18nResources>,
  defaults: { locale?: SupportedLocale; debug?: boolean } = {},
): (key: string, opts?: TOptions) => string {
  const en = resources[DEFAULT_LOCALE] ?? {};
  return (key, opts) => {
    const debug = opts?.debug ?? defaults.debug ?? false;
    const locale = resolveLocale(opts?.locale === undefined ? defaults.locale : opts.locale);

    // Lookup order for a counted key: the active language's own form for this
    // plural category, then that language's `_other` (languages like de/fr/hi
    // ship only one form, and their own wording beats English's `_one`), then
    // English by category, then English `_other`.
    let resolved: string | undefined;
    if (opts?.count !== undefined) {
      const cat = pluralCategory(opts.count);
      const byCategory = `${key}_${cat}`;
      const other = `${key}_other`;
      const lang = locale !== DEFAULT_LOCALE ? resources[locale] : undefined;
      resolved = lang?.[byCategory] ?? lang?.[other] ?? en[byCategory] ?? en[other];
    }
    if (resolved === undefined) {
      resolved = (locale !== DEFAULT_LOCALE ? resources[locale]?.[key] : undefined) ?? en[key];
    }

    if (resolved === undefined) {
      return debug ? `[missing:${locale}:${key}]` : key;
    }
    return interpolate(resolved, opts?.vars);
  };
}

/**
 * Replace `{name}` with `vars.name`. Unknown placeholders are left verbatim
 * (a half-translated string should show the English placeholder, not nothing).
 * `{name}` occurrences inside replacement values are NOT re-scanned, so a
 * translation can never inject another key's interpolation.
 */
export function interpolate(template: string, vars?: I18nVars): string {
  if (!vars) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => {
    const v = vars[name];
    return v === undefined || v === null ? whole : String(v);
  });
}

/**
 * Validate a translation file against the English source: every key present,
 * no extras, every `{placeholder}` set identical, no empty strings/whitespace.
 * Used by the parity test so a contributor's de/fr/hi JSON can never ship with
 * a key that would silently fall back mid-release or interpolate wrong.
 */
export function validateTranslations(
  en: I18nResources,
  locale: string,
  tr: I18nResources,
): string[] {
  const errors: string[] = [];
  const enKeys = Object.keys(en);
  const trKeys = new Set(Object.keys(tr));

  for (const k of enKeys) {
    if (!trKeys.has(k)) {
      // `*_other` is the only form required of other languages; `*_one` is
      // English-shaped and may be omitted (see pluralCategory).
      if (k.endsWith("_one")) continue;
      errors.push(`${locale}: missing key ${k}`);
    } else if (tr[k] === undefined || tr[k].trim() === "") {
      errors.push(`${locale}: empty value for ${k}`);
    }
  }
  for (const k of trKeys) {
    if (!(k in en)) errors.push(`${locale}: unknown key ${k} (not in en)`);
  }
  for (const k of enKeys) {
    if (!(k in tr)) continue;
    // Compare placeholder *sets*, not order: interpolation is name-based, so
    // "Showing {from}–{to} of {total}" legitimately reorders in other
    // languages ("{total} में से {from}–{to}").
    const enPh = [...placeholders(en[k] ?? "")].sort().join(",");
    const trPh = [...placeholders(tr[k] ?? "")].sort().join(",");
    if (enPh !== trPh) {
      errors.push(`${locale}: placeholders for ${k} differ (en [${enPh}] vs ${locale} [${trPh}])`);
    }
  }
  return errors;
}

/** Placeholder names in a template, in first-appearance order, deduped. */
export function placeholders(template: string): string[] {
  const seen = new Set<string>();
  for (const m of template.matchAll(/\{(\w+)\}/g)) {
    if (m[1]) seen.add(m[1]);
  }
  return [...seen];
}

/**
 * Which locale a UI should actually render, from the precedence the web app
 * implements (most specific first):
 *
 *  1. `storedForUser` — the choice written to localStorage for THIS account when
 *     the switcher was used (applied before `/me` answers, so there is no flash);
 *  2. `profile` — `User.locale`, the preference that follows the account across
 *     devices and wins over a stale local echo;
 *  3. `browser` — `navigator.language`;
 *  4. `fallback` — en.
 *
 * A stored choice for a *different* account is never passed as (1) — callers key
 * localStorage by user id — so signing in as someone else cannot inherit this
 * browser's last choice.
 *
 * `source` is returned so callers/tests can tell "explicit choice" from
 * "guessed", which matters for prefilling the switcher ("Browser (de)" vs "de").
 */
export interface LocaleCandidates {
  storedForUser?: string | null;
  profile?: string | null;
  browser?: string | null;
  fallback?: SupportedLocale;
}

export interface ResolvedLocale {
  locale: SupportedLocale;
  source: "storage" | "profile" | "browser" | "default";
}

export function resolveEffectiveLocale(candidates: LocaleCandidates): ResolvedLocale {
  const fallback = candidates.fallback ?? DEFAULT_LOCALE;
  const ordered: Array<[string | null | undefined, ResolvedLocale["source"]]> = [
    [candidates.storedForUser, "storage"],
    [candidates.profile, "profile"],
    [candidates.browser, "browser"],
  ];
  for (const [value, source] of ordered) {
    if (!value) continue;
    const resolved = resolveLocale(value);
    // A stored/browser tag that is not shipped (or is only a region of a
    // shipped one) still counts when it folds: "de-AT" is a real German
    // preference, while "zh" is unsupported and must not short-circuit the
    // remaining candidates.
    if (resolved !== DEFAULT_LOCALE || normalizeTag(value) === DEFAULT_LOCALE) {
      return { locale: resolved, source };
    }
  }
  return { locale: fallback, source: "default" };
}

function normalizeTag(v: string): string {
  return v.toLowerCase().split("-")[0] ?? "";
}
