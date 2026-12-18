/**
 * Locale persistence + resolution for the web UI (T4-i18n).
 *
 * Everything that touches the browser (localStorage, navigator, ?debugi18n)
 * reaches the DOM only through the small `Browser` seam below, so the
 * resolution rules — which are the part that can actually be wrong — are
 * unit-testable with a fake in a plain node environment (there is no jsdom in
 * this workspace and none is being added).
 *
 * Precedence (see resolveEffectiveLocale in @inv/shared):
 *   1. per-user localStorage echo   — applied immediately, before /me answers,
 *                                     so a reload never flashes English;
 *   2. User.locale from /me         — the account's own choice, follows the
 *                                     user to a different browser;
 *   3. navigator.language           — folded to a shipped tag;
 *   4. en.
 *
 * localStorage is keyed by user id (`rackmap.locale.<userId>`) on purpose: a
 * shared operator terminal must not carry the previous operator's choice into
 * the next one's session.
 */
import { resolveEffectiveLocale, type SupportedLocale } from "@inv/shared";

export const STORAGE_PREFIX = "rackmap.locale.";
export const DEBUG_QUERY_FLAG = "debugi18n";

/** The only browser surface this module needs; tests pass a fake. */
export interface Browser {
  readStorage(key: string): string | null;
  writeStorage(key: string, value: string): void;
  removeStorage(key: string): void;
  /** `navigator.language` ("en-US", "de", …) or null when unknown. */
  navigatorLanguage(): string | null;
  /** Value of a URL query parameter, or null when absent. */
  queryParam(name: string): string | null;
}

const realBrowser: Browser = {
  readStorage: (k) => localStorage.getItem(k),
  writeStorage: (k, v) => localStorage.setItem(k, v),
  removeStorage: (k) => localStorage.removeItem(k),
  navigatorLanguage: () => navigator.language ?? null,
  queryParam: (name) => new URL(window.location.href).searchParams.get(name),
};

export function storageKeyFor(userId: string): string {
  return `${STORAGE_PREFIX}${userId}`;
}

export function readStoredLocale(browser: Browser | undefined, userId: string): string | null {
  try {
    return (browser ?? realBrowser).readStorage(storageKeyFor(userId));
  } catch {
    // Private-mode Safari throws on any localStorage access; locale is cosmetic.
    return null;
  }
}

export function writeStoredLocale(
  browser: Browser | undefined,
  userId: string,
  locale: SupportedLocale,
): void {
  try {
    (browser ?? realBrowser).writeStorage(storageKeyFor(userId), locale);
  } catch {
    /* see readStoredLocale */
  }
}

export function clearStoredLocale(browser: Browser | undefined, userId: string): void {
  try {
    (browser ?? realBrowser).removeStorage(storageKeyFor(userId));
  } catch {
    /* see readStoredLocale */
  }
}

export interface LocaleResolution {
  locale: SupportedLocale;
  /** Which candidate won — drives "Auto (browser: de)" copy and tests. */
  source: "storage" | "profile" | "browser" | "default";
  /** True when the winning candidate is an explicit user choice. */
  explicit: boolean;
  /** True when `?debugi18n=1` requested missing-key markers. */
  debug: boolean;
}

/**
 * One-shot resolution for a render. `profileLocale` is `null` while `/me` is
 * still loading — the storage echo carries the choice across the gap.
 */
export function resolveBrowserLocale(opts: {
  userId?: string | null;
  profileLocale?: string | null;
  browser?: Browser;
}): LocaleResolution {
  const b = opts.browser ?? realBrowser;
  const stored = opts.userId ? readStoredLocale(b, opts.userId) : null;
  const r = resolveEffectiveLocale({
    storedForUser: stored,
    profile: opts.profileLocale ?? null,
    browser: b.navigatorLanguage(),
  });
  return {
    locale: r.locale,
    source: r.source,
    explicit: r.source === "storage" || r.source === "profile",
    debug: debugFlagOn(b),
  };
}

/**
 * `?debugi18n=1` turns missing keys into visible `[missing:de:key]` markers.
 * Off unless the flag is exactly "1" — a shared demo install should not pick
 * up a debug mode from a stray "?debugi18n=true" bookmark.
 */
export function debugFlagOn(browser: Browser): boolean {
  try {
    return browser.queryParam(DEBUG_QUERY_FLAG) === "1";
  } catch {
    return false;
  }
}

/** Best-effort "what would an unconfigured user get", for the Auto option. */
export function browserLocaleLabel(browser: Browser = realBrowser): SupportedLocale {
  // Only the browser candidate participates — no storage, no profile.
  return resolveEffectiveLocale({ browser: safeNavigatorLanguage(browser) }).locale;
}

function safeNavigatorLanguage(browser: Browser): string | null {
  try {
    return browser.navigatorLanguage();
  } catch {
    return null;
  }
}
