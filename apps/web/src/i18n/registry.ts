/**
 * Locale registry (T4-i18n). Adding a language is three steps:
 *   1. drop `locales/<lang>.json` (flat keys, en is the source of truth),
 *   2. import + register it in `resources` below,
 *   3. add the tag to SUPPORTED_LOCALES in packages/shared/src/i18n.ts (the
 *      API validates `PATCH /me/locale` against that same list).
 * The parity test (i18n-resources.test.ts) fails the build if the JSON file
 * misses a key or changes a {placeholder}. See docs/i18n.md.
 */
import type { I18nResources } from "@inv/shared";
import en from "./locales/en.json";
import de from "./locales/de.json";
import fr from "./locales/fr.json";
import hi from "./locales/hi.json";

export const resources: Record<string, I18nResources> = {
  en,
  de,
  fr,
  hi,
};
