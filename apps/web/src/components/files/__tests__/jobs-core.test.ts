/**
 * T5-FM-JOBS web unit tests — the PURE logic behind the panel:
 *
 *  1. buildSpec()/specToDraft() round-trip. This matters because the draft is
 *     the ONLY view of a stored FilterSpec an editor can change; a silent loss
 *     here weakens a production backup the moment someone hits Save. Lossy
 *     cases must be REPORTED (the form shows the warning), never quiet.
 *  2. The emitted spec is exactly the grammar parseFilterSpec() documents:
 *     both lists present, ext without dots, one-key preset rows.
 *  3. jobs-status: every status/stopReason string the API can send has a label
 *     (an unmapped one must echo verbatim, not blank out).
 *  4. Key parity for the jobs_ surface across all four locales (the global
 *     parity test covers the whole file; this pins the surface specifically,
 *     the way file-transfer-core.test.ts pins TRANSFER_KEYS).
 */
import { describe, it, expect } from "vitest";
import { buildSpec, specToDraft, emptyDraft, describeDraft, PRESET_CHOICES } from "../filter-core";
import { statusInfo, statusLabel, stopReasonLabel } from "../jobs-status";
import { resources } from "../../../i18n/registry";
import { SUPPORTED_LOCALES, createTranslate } from "@inv/shared";

const en = resources.en;

/** Every key this slice owns in the locale files. */
const JOB_KEYS = Object.keys(en)
  .filter((k) => k.startsWith("files.jobs_") || k === "nav.item_files_jobs")
  .sort();

describe("filter draft → FilterSpec", () => {
  it("emits both lists even when untouched (the grammar requires both)", () => {
    expect(buildSpec(emptyDraft())).toEqual({ include: [], exclude: [] });
  });

  it("preset chips become single-key rows, in tap order", () => {
    const d = { ...emptyDraft(), presets: ["logs", "config"] as const };
    expect(buildSpec({ ...d, presets: [...d.presets] })).toEqual({
      include: [{ preset: "logs" }, { preset: "config" }],
      exclude: [],
    });
  });

  it("ext list loses its dots and empty rules contribute nothing", () => {
    const d = emptyDraft();
    d.include = [{ ext: " .conf, yaml ,,", includeGlobs: "", excludeGlobs: "", includeRegex: "", includeHidden: false }];
    expect(buildSpec(d)).toEqual({ include: [{ ext: ["conf", "yaml"] }], exclude: [] });
  });

  it("an exclude row's regex lands in excludeRegex, not includeRegex", () => {
    const d = emptyDraft();
    d.exclude = [{ ext: "", includeGlobs: "", excludeGlobs: "", includeRegex: "\\.tmp$", includeHidden: false }];
    expect(buildSpec(d).exclude).toEqual([{ excludeRegex: ["\\.tmp$"] }]);
  });

  it("round-trips what it produced (draft → spec → draft → spec is stable)", () => {
    const d = emptyDraft();
    d.presets = ["config"];
    d.include = [{ ext: "txt,conf", includeGlobs: "**/*.conf\na/b.txt", excludeGlobs: "", includeRegex: "", includeHidden: true }];
    d.exclude = [{ ext: "", includeGlobs: "", excludeGlobs: "**/node_modules/**", includeRegex: "", includeHidden: false }];
    const spec1 = buildSpec(d);
    const { draft: back, lossy } = specToDraft(spec1);
    expect(lossy).toBe(false);
    expect(buildSpec(back)).toEqual(spec1);
  });

  it("reports LOSSY for fields the form cannot edit instead of dropping them silently", () => {
    // maxDepth / size bounds / preset rows WITH siblings — all valid server-side,
    // none representable in the draft. Saving from the form rewrites the spec,
    // so the form MUST show the warning.
    for (const spec of [
      { include: [{ maxDepth: 2 }], exclude: [] },
      { include: [{ preset: "config", includeGlobs: ["extra/*"] }], exclude: [] },
      { include: [{ minBytes: 10 }], exclude: [] },
    ]) {
      expect(specToDraft(spec).lossy, JSON.stringify(spec)).toBe(true);
    }
  });

  it("describeDraft summarizes for the table tooltip without exploding on junk", () => {
    const d = emptyDraft();
    d.presets = ["logs"];
    d.include = [{ ext: "log", includeGlobs: "", excludeGlobs: "", includeRegex: "", includeHidden: false }];
    expect(describeDraft(d)).toContain("logs");
    expect(describeDraft(specToDraft("not an object").draft)).toBe("—");
  });

  it("ships exactly the five UI presets (nothing-but-config stays engine-side)", () => {
    expect(PRESET_CHOICES).toEqual(["config", "logs", "code", "media", "certs"]);
  });
});

describe("jobs status vocabulary", () => {
  const tr = createTranslate(resources, { locale: "en" });

  it("every status the API can write has its own tone+label", () => {
    expect(statusInfo("ok").tone).toBe("ok");
    expect(statusInfo("partial").tone).toBe("warn");
    expect(statusInfo("failed").tone).toBe("error");
    expect(statusInfo("skipped-overlap").tone).toBe("neutral");
    expect(statusLabel(tr, "failed")).toBe("failed");
  });

  it("an unseen status renders its literal, not a blank or a crash", () => {
    expect(statusLabel(tr, "quantum-drift")).toBe("quantum-drift");
  });

  it("every literal stopReason of backup-core.ts has a label", () => {
    for (const r of ["no-matches", "maxFiles", "maxBytes", "scan-budget", "deadline", "per-file-errors", "per-file-skips"]) {
      const label = stopReasonLabel(tr, r);
      expect(label, r).not.toBe(r); // mapped, not echoed
      expect(label.trim()).not.toBe("");
    }
    expect(stopReasonLabel(tr, "brand-new-reason")).toBe("brand-new-reason");
  });
});

describe("jobs i18n surface (all four locales)", () => {
  it("exists and is non-trivial", () => {
    expect(JOB_KEYS.length).toBeGreaterThan(90);
  });

  for (const loc of SUPPORTED_LOCALES) {
    if (loc === "en") continue;
    it(`${loc} carries every jobs key`, () => {
      const missing = JOB_KEYS.filter((k) => !(k in resources[loc]));
      expect(missing).toEqual([]);
    });
  }

  it("t() resolves every jobs key in every locale (no mid-panel fallbacks)", () => {
    for (const loc of SUPPORTED_LOCALES) {
      const trl = createTranslate(resources, { locale: loc });
      for (const k of JOB_KEYS) {
        expect(trl(k), `${loc}:${k}`).not.toBe(k);
      }
    }
  });
});
