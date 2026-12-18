import { describe, it, expect } from "vitest";
import {
  DEFAULT_LOCALE,
  SUPPORTED_LOCALES,
  createTranslate,
  interpolate,
  isSupportedLocale,
  placeholders,
  pluralCategory,
  resolveEffectiveLocale,
  resolveLocale,
  validateTranslations,
} from "@inv/shared";

/**
 * The t() engine behind the whole UI (T4-i18n). It is pure JavaScript that
 * lives in @inv/shared, so it is tested here in the real suite rather than
 * depending on browser test infrastructure the web app does not have.
 */
describe("resolveLocale", () => {
  it("passes through supported tags", () => {
    for (const l of SUPPORTED_LOCALES) {
      expect(resolveLocale(l)).toBe(l);
    }
  });

  it("is case-insensitive and folds region subtags", () => {
    expect(resolveLocale("DE")).toBe("de");
    expect(resolveLocale("en-US")).toBe("en");
    expect(resolveLocale("de-AT")).toBe("de");
    expect(resolveLocale("fr-CA")).toBe("fr");
    expect(resolveLocale("hi-IN")).toBe("hi");
  });

  it("treats empty/null as 'no preference' → fallback", () => {
    expect(resolveLocale(null)).toBe(DEFAULT_LOCALE);
    expect(resolveLocale("")).toBe(DEFAULT_LOCALE);
    expect(resolveLocale(undefined)).toBe(DEFAULT_LOCALE);
  });

  it("falls back for unsupported languages and junk", () => {
    expect(resolveLocale("zh")).toBe("en");
    expect(resolveLocale("klingon")).toBe("en");
    expect(resolveLocale("es-MX")).toBe("en");
    expect(resolveLocale("en-x-pirate")).toBe("en"); // primary tag "en" folds to en
  });

  it("honours an explicit fallback argument", () => {
    expect(resolveLocale("zz", "fr")).toBe("fr");
    expect(resolveLocale("it", "de")).toBe("de");
  });

  it("isSupportedLocale rejects region forms and non-strings", () => {
    expect(isSupportedLocale("en")).toBe(true);
    expect(isSupportedLocale("en-US")).toBe(false);
    expect(isSupportedLocale(null)).toBe(false);
    expect(isSupportedLocale(42)).toBe(false);
  });
});

describe("interpolate", () => {
  it("substitutes string, number and boolean vars", () => {
    expect(interpolate("{n} servers on {site}", { n: 3, site: "dc1" })).toBe("3 servers on dc1");
    expect(interpolate("{ok}", { ok: true })).toBe("true");
  });

  it("leaves unknown and nullish placeholders verbatim", () => {
    expect(interpolate("hello {name}", {})).toBe("hello {name}");
    expect(interpolate("hello {name}", { name: null })).toBe("hello {name}");
    expect(interpolate("hello {name}", { name: undefined })).toBe("hello {name}");
    expect(interpolate("hello {name}", undefined)).toBe("hello {name}");
  });

  it("substitutes every occurrence and does not re-scan values", () => {
    expect(interpolate("{a} {a} {a}", { a: "x" })).toBe("x x x");
    // A value that looks like a placeholder must not be expanded (no injection
    // of other keys' interpolation through translated content).
    expect(interpolate("{a}", { a: "{b}", b: "boom" })).toBe("{b}");
  });

  it("ignores braces that are not identifier-shaped placeholders", () => {
    expect(interpolate("json {a b} {} {a-b}", { a: "x" })).toBe("json {a b} {} {a-b}");
    // digit-only names are identifier-shaped to \w+ and substitute when given
    expect(interpolate("{1}", { "1": "x" })).toBe("x");
  });
});

describe("pluralCategory", () => {
  it("matches English plural rules used by the _one/_other keys", () => {
    expect(pluralCategory(1)).toBe("one");
    expect(pluralCategory(0)).toBe("other");
    expect(pluralCategory(2)).toBe("other");
    expect(pluralCategory(-1)).toBe("other");
    expect(pluralCategory(1.5)).toBe("other");
  });
});

const RES = {
  en: {
    "common.btn_save": "Save",
    "servers.count_one": "{n} server",
    "servers.count_other": "{n} servers",
    "nav.title": "RackMap",
  },
  de: {
    "common.btn_save": "Speichern",
    "servers.count_other": "{n} Server",
  },
  fr: {
    "common.btn_save": "Enregistrer",
  },
  hi: {
    "common.btn_save": "सहेजें",
  },
};

describe("createTranslate", () => {
  const t = createTranslate(RES);

  it("returns English by default", () => {
    expect(t("common.btn_save")).toBe("Save");
    expect(t("common.btn_save", { locale: null })).toBe("Save");
  });

  it("returns the active language and falls through key-by-key to en", () => {
    expect(t("common.btn_save", { locale: "de" })).toBe("Speichern");
    expect(t("common.btn_save", { locale: "fr" })).toBe("Enregistrer");
    expect(t("common.btn_save", { locale: "hi" })).toBe("सहेजें");
    // de has no nav.title → English, not the key.
    expect(t("nav.title", { locale: "de" })).toBe("RackMap");
  });

  it("interpolates vars through t()", () => {
    expect(t("servers.count_other", { locale: "en", vars: { n: 7 } })).toBe("7 servers");
  });

  it("picks _one/_other from count", () => {
    expect(t("servers.count", { locale: "en", count: 1, vars: { n: 1 } })).toBe("1 server");
    expect(t("servers.count", { locale: "en", count: 9, vars: { n: 9 } })).toBe("9 servers");
    expect(t("servers.count", { locale: "en", count: 0, vars: { n: 0 } })).toBe("0 servers");
  });

  it("falls back to the plain key when no plural form exists, and to en plurals", () => {
    // hi has no servers.count_* at all → plain key? no → en plural.
    expect(t("servers.count", { locale: "hi", count: 2, vars: { n: 2 } })).toBe("2 servers");
    // de ships only _other, so count=1 must still land on German _other.
    expect(t("servers.count", { locale: "de", count: 1, vars: { n: 1 } })).toBe("1 Server");
  });

  it("folds region tags", () => {
    expect(t("common.btn_save", { locale: "de-AT" })).toBe("Speichern");
    expect(t("common.btn_save", { locale: "fr-CA" })).toBe("Enregistrer");
  });

  it("unknown key returns the key itself and a debug marker in debug mode", () => {
    expect(t("does.not_exist")).toBe("does.not_exist");
    expect(t("does.not_exist", { locale: "de" })).toBe("does.not_exist");

    const debug = createTranslate(RES, { debug: true });
    expect(debug("does.not_exist", { locale: "de" })).toBe("[missing:de:does.not_exist]");
    expect(debug("common.btn_save", { locale: "de" })).toBe("Speichern");
    // Per-call debug=false overrides a debug-defaulted instance.
    expect(debug("does.not_exist", { debug: false })).toBe("does.not_exist");
  });

  it("a locale with no resources at all still renders en (never blank)", () => {
    expect(t("common.btn_save", { locale: "en" })).toBe("Save");
    const empty = createTranslate({ en: RES.en });
    expect(empty("common.btn_save", { locale: "de" })).toBe("Save");
  });

  it("instance defaults: locale applies when the call omits it", () => {
    const de = createTranslate(RES, { locale: "de" });
    expect(de("common.btn_save")).toBe("Speichern");
    // Explicit per-call locale still beats the instance default.
    expect(de("common.btn_save", { locale: "fr" })).toBe("Enregistrer");
  });

  it("empty-string translations render empty (a real choice, not a miss)", () => {
    const withEmpty = createTranslate({
      en: { "x.y": "Hello" },
      de: { "x.y": "" },
    });
    expect(withEmpty("x.y", { locale: "de" })).toBe("");
  });

  it("resource trees missing en entirely never throw", () => {
    const noEn = createTranslate({ de: { "x.y": "Hallo" } } as never);
    expect(noEn("x.y", { locale: "de" })).toBe("Hallo");
    expect(noEn("x.y", { locale: "en" })).toBe("x.y");
  });
});

describe("placeholders", () => {
  it("lists names in order, deduped", () => {
    expect(placeholders("{a} {b} {a}")).toEqual(["a", "b"]);
    expect(placeholders("plain")).toEqual([]);
  });
});

describe("validateTranslations", () => {
  it("accepts a set with en minus _one keys and matching placeholders", () => {
    const en = { "a_one": "{n} item", "a_other": "{n} items", "b": "hi" };
    const de = { "a_other": "{n} Artikel", b: "Hallo" };
    expect(validateTranslations(en, "de", de)).toEqual([]);
  });

  it("reports missing keys, empty values, and extra keys", () => {
    const en = { a: "A", b: "B", c: "C" };
    const de = { a: "", b: "B", extra: "X" };
    const errors = validateTranslations(en, "de", de);
    expect(errors).toContain("de: empty value for a");
    expect(errors).toContain("de: missing key c");
    expect(errors.some((e) => e.includes("unknown key extra"))).toBe(true);
  });

  it("reports placeholder mismatches", () => {
    const en = { a: "{n} of {total}" };
    const de = { a: "{n} von gesamt" };
    const errors = validateTranslations(en, "de", de);
    expect(errors.length).toBe(1);
    expect(errors[0]).toContain("placeholders for a differ");
  });
});

describe("resolveEffectiveLocale", () => {
  it("prefers the per-user localStorage echo", () => {
    expect(
      resolveEffectiveLocale({ storedForUser: "de", profile: "fr", browser: "hi" }),
    ).toEqual({ locale: "de", source: "storage" });
  });

  it("profile beats browser; browser beats the default", () => {
    expect(resolveEffectiveLocale({ profile: "fr", browser: "hi" })).toEqual({
      locale: "fr",
      source: "profile",
    });
    expect(resolveEffectiveLocale({ browser: "hi" })).toEqual({ locale: "hi", source: "browser" });
    expect(resolveEffectiveLocale({})).toEqual({ locale: "en", source: "default" });
    expect(resolveEffectiveLocale({ storedForUser: null, profile: null, browser: null })).toEqual({
      locale: "en",
      source: "default",
    });
  });

  it("unsupported candidates fall through instead of short-circuiting", () => {
    expect(resolveEffectiveLocale({ profile: "zh", browser: "de" })).toEqual({
      locale: "de",
      source: "browser",
    });
    expect(resolveEffectiveLocale({ storedForUser: "klingon", profile: "fr" })).toEqual({
      locale: "fr",
      source: "profile",
    });
    expect(resolveEffectiveLocale({ browser: "es" }).locale).toBe("en");
  });

  it("region forms count as their language", () => {
    expect(resolveEffectiveLocale({ browser: "de-AT" })).toEqual({
      locale: "de",
      source: "browser",
    });
    // "en-US" is an explicit English preference, not "no preference": it still
    // stops the walk, with source attributed to the candidate that carried it.
    expect(resolveEffectiveLocale({ browser: "en-US", profile: "de" })).toEqual({
      locale: "de",
      source: "profile",
    });
    expect(resolveEffectiveLocale({ profile: "en-GB" })).toEqual({
      locale: "en",
      source: "profile",
    });
  });
});
