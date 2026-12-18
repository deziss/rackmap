/**
 * Module-level translate access (T4-i18n).
 *
 * `<LangProvider>` keeps a React context as the source of truth for
 * rendering, and mirrors the active instance here so code that runs outside
 * the React tree (the `apiFetch` error path, the security-lock timer, a
 * module-level toast helper) can still localise one string without prop
 * drilling. Reads must never depend on it for rendering; it is a convenience
 * for imperative call sites.
 */
import { createTranslate, DEFAULT_LOCALE, type SupportedLocale } from "@inv/shared";
import { resources } from "./registry";

export type Translate = ReturnType<typeof createTranslate>;

let current: { locale: SupportedLocale; debug: boolean } = {
  locale: DEFAULT_LOCALE,
  debug: false,
};

/** Called by LangProvider whenever the effective locale changes. */
export function setActiveLocale(locale: SupportedLocale, debug: boolean): void {
  current = { locale, debug };
  if (typeof document !== "undefined") {
    document.documentElement.lang = locale;
  }
}

export function getActiveLocale(): SupportedLocale {
  return current.locale;
}

/**
 * Translate using the active locale. Prefer `useT()` inside components so a
 * locale change re-renders them; this function reads whatever was current at
 * call time.
 */
export function t(key: string, opts?: Parameters<Translate>[1]): string {
  return translate(current.locale, key, opts);
}

/** Translate at an explicit locale — what the context's `t` closes over. */
export function translate(
  locale: SupportedLocale,
  key: string,
  opts?: Parameters<Translate>[1],
): string {
  const debug = opts?.debug ?? current.debug;
  return createTranslate(resources, { locale, debug })(key, opts);
}
