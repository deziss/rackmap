/**
 * Resource-set guards (T4-i18n): every shipped language carries every en key
 * with identical {placeholders}; `t()` behaves through the registry the app
 * actually uses; and the en set keeps the exact strings the UI had before
 * extraction for a few load-bearing anchors (pixel-identical guarantee).
 */
import { describe, expect, it } from "vitest";
import { SUPPORTED_LOCALES, validateTranslations, createTranslate } from "@inv/shared";
import { resources } from "../registry";

const en = resources.en;

describe("translation parity", () => {
  it("registry carries exactly SUPPORTED_LOCALES, en included", () => {
    expect(Object.keys(resources).sort()).toEqual([...SUPPORTED_LOCALES].sort());
  });

  for (const loc of SUPPORTED_LOCALES) {
    if (loc === "en") continue;
    it(`${loc} covers every en key with matching placeholders`, () => {
      expect(validateTranslations(en, loc, resources[loc])).toEqual([]);
    });
  }

  it("en has no duplicate-looking near misses and no empty values", () => {
    for (const [k, v] of Object.entries(en)) {
      expect(k, `key ${k} empty`).toBe(k.trim());
      expect(v.trim(), `empty value for ${k}`).not.toBe("");
    }
  });

  it("key names follow namespace.snake_case and plurals use _one/_other", () => {
    for (const k of Object.keys(en)) {
      expect(k, `bad key shape: ${k}`).toMatch(/^[a-z0-9_]+\.[a-z0-9_.]+$/);
      if (k.endsWith("_one") || k.endsWith("_other")) {
        const base = k.replace(/_(one|other)$/, "");
        expect(en, `${k} without en ${base}_other`).toHaveProperty(`${base}_other`);
      }
    }
  });
});

describe("t() through the app registry", () => {
  it("resolves a core string in each language", () => {
    expect(createTranslate(resources, { locale: "en" })("common.btn_save")).toBe("Save");
    expect(createTranslate(resources, { locale: "de" })("common.btn_save")).toBe("Speichern");
    expect(createTranslate(resources, { locale: "fr" })("common.btn_save")).toBe("Enregistrer");
    expect(createTranslate(resources, { locale: "hi" })("common.btn_save")).toBe("सहेजें");
  });

  it("missing key falls back to the key, or a debug marker with debug on", () => {
    const tr = createTranslate(resources, { locale: "de" });
    expect(tr("does.not_exist")).toBe("does.not_exist");
    const dbg = createTranslate(resources, { locale: "de", debug: true });
    expect(dbg("does.not_exist")).toBe("[missing:de:does.not_exist]");
  });

  it("every literal t(\"key\") in the source tree exists in en.json", async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const srcRoot = path.resolve(__dirname, "../.."); // apps/web/src
    const keysUsed = new Map<string, string>();
    const walk = (dir: string) => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          if (entry.name !== "node_modules") walk(p);
        } else if (/\.tsx?$/.test(entry.name)) {
          const code = fs.readFileSync(p, "utf8");
          for (const m of code.matchAll(/\bt\(\s*"([a-z0-9_.]+)"/g)) {
            if (!keysUsed.has(m[1])) keysUsed.set(m[1], p);
          }
        }
      }
    };
    walk(srcRoot);
    // Plural roots ("time.mins_ago") are written bare in code but shipped as
    // *_one / *_other forms; the engine resolves them as plural counts.
    const has = (k: string) =>
      k in en || `${k}_other` in en || `${k}_one` in en;
    const missing = [...keysUsed.keys()].filter((k) => !has(k));
    expect(missing, `missing keys: ${missing.map((k) => `${k}@${keysUsed.get(k)}`).join(", ")}`).toEqual([]);
    expect(keysUsed.size).toBeGreaterThan(250);
  });

  it("en strings at load-bearing anchors are the pre-exact originals", () => {
    // These are asserted verbatim by Playwright e2e specs (auth.spec,
    // servers.spec). If one of these changes, English UI changed. Fix the
    // resource, not the test.
    expect(en["auth.btn_signin"]).toBe("Sign in");
    expect(en["nav.item_servers"]).toBe("Servers");
    expect(en["common.btn_signout"]).toBe("Sign out");
  });
});
