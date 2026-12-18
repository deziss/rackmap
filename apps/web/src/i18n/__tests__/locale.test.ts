/**
 * Locale persistence + resolution (T4-i18n).
 *
 * The `Browser` seam is the only thing these tests fake; the precedence rules
 * themselves live in `resolveEffectiveLocale` (@inv/shared) and are covered by
 * the API suite too — what is tested here is the web-side glue: keying by user
 * id, tolerating a throwing localStorage, and the ?debugi18n flag.
 */
import { describe, expect, it } from "vitest";
import {
  browserLocaleLabel,
  clearStoredLocale,
  debugFlagOn,
  readStoredLocale,
  resolveBrowserLocale,
  storageKeyFor,
  writeStoredLocale,
  type Browser,
} from "../locale";

function fakeBrowser(opts: {
  storage?: Record<string, string>;
  language?: string | null;
  query?: Record<string, string>;
  throwing?: boolean;
}): Browser & { storage: Record<string, string> } {
  const storage = { ...(opts.storage ?? {}) };
  const boom = () => {
    if (opts.throwing) throw new Error("SecurityError: storage disabled");
  };
  return {
    storage,
    readStorage: (k) => {
      boom();
      return storage[k] ?? null;
    },
    writeStorage: (k, v) => {
      boom();
      storage[k] = v;
    },
    removeStorage: (k) => {
      boom();
      delete storage[k];
    },
    navigatorLanguage: () => opts.language ?? null,
    queryParam: (name) => opts.query?.[name] ?? null,
  };
}

describe("storage key", () => {
  it("is namespaced and per-user", () => {
    expect(storageKeyFor("u1")).toBe("rackmap.locale.u1");
    expect(storageKeyFor("u1")).not.toBe(storageKeyFor("u2"));
  });
});

describe("read/write/clear stored locale", () => {
  it("round-trips a value for one user", () => {
    const b = fakeBrowser({});
    writeStoredLocale(b, "u1", "de");
    expect(readStoredLocale(b, "u1")).toBe("de");
    expect(readStoredLocale(b, "u2")).toBeNull();
    clearStoredLocale(b, "u1");
    expect(readStoredLocale(b, "u1")).toBeNull();
  });

  it("never throws when storage is unavailable (private mode)", () => {
    const b = fakeBrowser({ throwing: true });
    expect(() => writeStoredLocale(b, "u1", "fr")).not.toThrow();
    expect(readStoredLocale(b, "u1")).toBeNull();
    expect(() => clearStoredLocale(b, "u1")).not.toThrow();
  });
});

describe("resolveBrowserLocale", () => {
  it("prefers the per-user stored echo over profile and browser", () => {
    const b = fakeBrowser({
      storage: { "rackmap.locale.u1": "hi" },
      language: "de",
    });
    const r = resolveBrowserLocale({ userId: "u1", profileLocale: "fr", browser: b });
    expect(r).toMatchObject({ locale: "hi", source: "storage", explicit: true });
  });

  it("falls to the profile value when no echo exists", () => {
    const b = fakeBrowser({ language: "de" });
    const r = resolveBrowserLocale({ userId: "u1", profileLocale: "fr", browser: b });
    expect(r).toMatchObject({ locale: "fr", source: "profile", explicit: true });
  });

  it("falls to the browser language with no user at all (login page)", () => {
    const b = fakeBrowser({ language: "de-AT" });
    const r = resolveBrowserLocale({ userId: null, profileLocale: null, browser: b });
    expect(r).toMatchObject({ locale: "de", source: "browser", explicit: false });
  });

  it("ends at en for an unknown browser language", () => {
    const b = fakeBrowser({ language: "ja-JP" });
    const r = resolveBrowserLocale({ userId: null, profileLocale: null, browser: b });
    expect(r).toMatchObject({ locale: "en", source: "default", explicit: false });
  });

  it("ignores a garbage stored value instead of short-circuiting", () => {
    const b = fakeBrowser({
      storage: { "rackmap.locale.u1": "klingon" },
      language: "fr",
    });
    const r = resolveBrowserLocale({ userId: "u1", profileLocale: null, browser: b });
    expect(r).toMatchObject({ locale: "fr", source: "browser" });
  });

  it("still resolves when storage throws", () => {
    const b = fakeBrowser({ throwing: true, language: "de" });
    const r = resolveBrowserLocale({ userId: "u1", profileLocale: null, browser: b });
    expect(r).toMatchObject({ locale: "de", source: "browser" });
  });
});

describe("?debugi18n flag", () => {
  it("is on only for exactly ?debugi18n=1", () => {
    expect(debugFlagOn(fakeBrowser({ query: { debugi18n: "1" } }))).toBe(true);
    expect(debugFlagOn(fakeBrowser({ query: { debugi18n: "true" } }))).toBe(false);
    expect(debugFlagOn(fakeBrowser({ query: { debugi18n: "0" } }))).toBe(false);
    expect(debugFlagOn(fakeBrowser({}))).toBe(false);
  });

  it("surfaces through resolveBrowserLocale and survives a throwing seam", () => {
    const on = resolveBrowserLocale({
      userId: null,
      browser: fakeBrowser({ query: { debugi18n: "1" }, language: "de" }),
    });
    expect(on.debug).toBe(true);
    expect(on.locale).toBe("de");

    const boomBrowser: Browser = {
      readStorage: () => null,
      writeStorage: () => {},
      removeStorage: () => {},
      navigatorLanguage: () => "de",
      queryParam: () => {
        throw new Error("no location");
      },
    };
    expect(() => debugFlagOn(boomBrowser)).not.toThrow();
    expect(debugFlagOn(boomBrowser)).toBe(false);
  });
});

describe("browserLocaleLabel", () => {
  it("reflects only the browser candidate", () => {
    expect(browserLocaleLabel(fakeBrowser({ language: "fr" }))).toBe("fr");
    expect(browserLocaleLabel(fakeBrowser({ language: "en-GB" }))).toBe("en");
    expect(browserLocaleLabel(fakeBrowser({ language: null }))).toBe("en");
  });

  it("degrades to en when navigator is unreadable", () => {
    const boom: Browser = {
      readStorage: () => null,
      writeStorage: () => {},
      removeStorage: () => {},
      navigatorLanguage: () => {
        throw new Error("no navigator");
      },
      queryParam: () => null,
    };
    expect(browserLocaleLabel(boom)).toBe("en");
  });
});
