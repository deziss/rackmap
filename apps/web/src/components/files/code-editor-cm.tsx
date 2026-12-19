import { useEffect, useRef } from "react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, drawSelection, highlightActiveLine, lineNumbers, rectangularSelection, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting, HighlightStyle, bracketMatching, indentOnInput, StreamLanguage } from "@codemirror/language";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { basicSetup as cmBasicSetup } from "codemirror";
import { oneDark } from "@codemirror/theme-one-dark";
import { tags as t } from "@lezer/highlight";
import type { CodeEditorProps } from "./code-editor";
import { languageIdOf } from "./code-editor";

/**
 * The actual CodeMirror 6 component. Its own file == its own lazy chunk (see
 * code-editor.tsx). Loaded only once a file is opened; never touched by the
 * list/browse path. `loadLanguage`/`languageIdOf` are injected so the heavy
 * lazy imports live HERE, not in the thin loader.
 */

export interface CodeMirrorEditorProps extends CodeEditorProps {
  loadLanguage: (id: string) => Promise<unknown>;
}

/**
 * Base palette is oneDark (the reference dark CodeMirror theme — proven
 * contrast for every token type), layered with app overrides so the editor
 * sits inside the card instead of fighting it. An earlier homemade theme used
 * `caretColor: hsl(var(--foreground))`, but this project exposes oklch
 * `--color-*` variables (Tailwind v4), so `--foreground` was undefined, the
 * caret-color declaration parsed to garbage and the caret was invisible.
 * Colors that must come from CM live here as literals; only safe cosmetic
 * overrides use real CSS variables.
 */
/**
 * Base palette. oneDark ships its own HighlightStyle, but it only applies when
 * the editor is registered as a dark theme (EditorView.darkTheme facet) —
 * without that, CM's base light rules (black caret, black cursor) fought our
 * dark card and the caret vanished. dark:true + oneDark together fix the caret
 * at the root; appTokens below then re-colours the token classes stream modes
 * emit (nginx/ini/sheller leave many tokens at body color otherwise).
 */
const appTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "12.5px", backgroundColor: "transparent" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono, ui-monospace, monospace)", lineHeight: "1.6" },
  // Explicit bright caret: never depends on inherited color or UI variables.
  ".cm-content": { padding: "10px 0", caretColor: "#f8fafc" },
  ".cm-cursor, .cm-dropCursor": { borderLeft: "2px solid #f8fafc", marginLeft: "-1px" },
  ".cm-gutters": { backgroundColor: "transparent", borderRight: "1px solid rgb(255 255 255 / 0.08)" },
  ".cm-activeLine": { backgroundColor: "rgb(148 163 184 / 0.07)" },
  ".cm-activeLineGutter": { backgroundColor: "rgb(148 163 184 / 0.10)" },
  "&.cm-focused .cm-selectionBackground, .cm-selectionBackground, .cm-content ::selection": {
    backgroundColor: "rgb(56 108 176 / 0.55)",
  },
  ".cm-selectionMatch": { backgroundColor: "rgb(148 163 184 / 0.22)" },
  "&.cm-focused .cm-selectionMatch": { backgroundColor: "rgb(148 163 184 / 0.30)" },
  ".cm-searchMatch": { backgroundColor: "rgb(204 163 61 / 0.28)", outline: "1px solid rgb(204 163 61 / 0.6)" },
  ".cm-searchMatch.cm-searchMatch-selected": { backgroundColor: "rgb(204 163 61 / 0.5)" },
  ".cm-panels": { backgroundColor: "rgb(22 27 34)", color: "#c9d1d9", fontSize: "12px" },
  ".cm-panels-bottom": { borderTop: "1px solid rgb(255 255 255 / 0.12)" },
  ".cm-button": { background: "rgb(48 54 61)", color: "#c9d1d9", border: "1px solid rgb(255 255 255 / 0.14)", borderRadius: "4px" },
  ".cm-textfield": { background: "rgb(13 17 23)", color: "#c9d1d9", border: "1px solid rgb(255 255 255 / 0.14)", borderRadius: "4px" },
  ".cm-matchingBracket, .cm-nonmatchingBracket": { backgroundColor: "rgb(148 163 184 / 0.18)", outline: "none" },
  ".cm-lineNumbers .cm-gutterElement": { padding: "0 10px 0 8px", minWidth: "2.2em" },
});

/**
 * Token palette. oneDark already ships a full HighlightStyle (it is part of
 * the theme extension), but stream-parser modes (nginx, dockerfile, ini,
 * shell…) emit a coarser tag set than lezer grammars, so a few tags carry the
 * whole color story for configs. This supplementary style (installed as a
 * `fallback: false` secondary highlighter — CM applies the FIRST matching
 * style, so ours wins where it speaks) pushes contrast up for exactly the
 * token classes ops files lean on: directives/keywords, strings, comments,
 * numbers, headings.
 */
const appTokens = HighlightStyle.define([
  { tag: [t.keyword, t.operatorKeyword, t.controlKeyword, t.moduleKeyword], color: "#c678dd", fontWeight: "600" },
  { tag: t.definition(t.variableName), color: "#e5c07b" },
  { tag: t.propertyName, color: "#61afef" },
  { tag: [t.string, t.special(t.string), t.regexp], color: "#98c379" },
  { tag: [t.number, t.bool, t.null, t.atom], color: "#d19a66" },
  { tag: [t.comment, t.blockComment, t.lineComment], color: "#7f848e", fontStyle: "italic" },
  { tag: [t.typeName, t.className, t.namespace], color: "#e5c07b" },
  { tag: [t.function(t.variableName), t.macroName], color: "#61afef" },
  // nginx/ini/shell stream modes lean hard on these three.
  { tag: t.tagName, color: "#e06c75", fontWeight: "600" },
  { tag: t.attributeName, color: "#d19a66" },
  { tag: t.heading, color: "#61afef", fontWeight: "700" },
  { tag: [t.link, t.url], color: "#56b6c2", textDecoration: "underline" },
  { tag: [t.separator, t.punctuation, t.bracket], color: "#abb2bf" },
  { tag: t.invalid, color: "#f44747" },
  { tag: t.strong, fontWeight: "700" },
  { tag: t.emphasis, fontStyle: "italic" },
]);

/**
 * Lazily loads ONE grammar (vite splits each lang package into its own chunk).
 * Only these exist; everything else is plain text. legacy-modes exports
 * StreamParser OBJECTS, usable only through StreamLanguage.define — that is
 * the ops-config payoff (shell/ini/toml with no per-grammar package upkeep).
 */
export async function loadLanguage(id: string): Promise<unknown> {
  switch (id) {
    case "json": return (await import("@codemirror/lang-json")).json();
    case "yaml": return (await import("@codemirror/lang-yaml")).yaml();
    case "markdown": return (await import("@codemirror/lang-markdown")).markdown();
    case "python": return (await import("@codemirror/lang-python")).python();
    case "javascript": return (await import("@codemirror/lang-javascript")).javascript();
    case "html": return (await import("@codemirror/lang-html")).html();
    case "css": return (await import("@codemirror/lang-css")).css();
    case "shell": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/shell")).shell);
    case "powershell": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/powershell")).powerShell);
    case "ini": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/properties")).properties);
    case "toml": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml);
    case "nginx": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/nginx")).nginx);
    case "dockerfile": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/dockerfile")).dockerFile);
    case "perl": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/perl")).perl);
    case "ruby": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/ruby")).ruby);
    case "sql": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/sql")).standardSQL);
    case "xml": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/xml")).xml);
    case "c": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/clike")).c);
    case "go": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/go")).go);
    case "lua": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/lua")).lua);
    default: return null;
  }
}

export function CodeMirrorEditor({ fileName, value, onChange, onSave, readOnly, firstLine, loadLanguage }: CodeMirrorEditorProps) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const viewRef = useRef<EditorView | null>(null);
  // Callbacks via refs so the view is built once and never rebuilt just
  // because the parent re-rendered (a rebuild would lose the cursor).
  const cbRef = useRef({ onChange, onSave });
  cbRef.current = { onChange, onSave };

  const langId = languageIdOf(fileName, firstLine ?? value.slice(0, 256).split("\n")[0]);

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    let disposed = false;

    // The Compartment is CM6's supported hot-swap seam: the async language
    // lands via reconfigure without ever rebuilding (and losing) the doc.
    const lang = new Compartment();
    const updateListener = EditorView.updateListener.of((u) => {
      if (u.docChanged && !readOnly) cbRef.current.onChange?.(u.state.doc.toString());
    });
    const saveKeymap = keymap.of([
      {
        key: "Mod-s",
        preventDefault: true,
        run: () => {
          cbRef.current.onSave?.();
          return true;
        },
      },
    ]);
    const view = new EditorView({
      state: EditorState.create({
        doc: value,
        extensions: [
          cmBasicSetup,
          lineNumbers(),
          history(),
          drawSelection(),
          indentOnInput(),
          bracketMatching(),
          rectangularSelection(),
          highlightActiveLine(),
          highlightActiveLineGutter(),
          highlightSelectionMatches(),
          // oneDark brings its own complete HighlightStyle; ours is registered
          // BEFORE it, and CM asks highlighters in registration order, so our
          // entries win wherever they speak and oneDark covers the rest.
          syntaxHighlighting(appTokens),
          oneDark,
          EditorView.lineWrapping,
          appTheme,
          saveKeymap,
          keymap.of([...defaultKeymap.filter((k) => k.key !== "Mod-s"), ...historyKeymap, indentWithTab, ...searchKeymap]),
          EditorState.readOnly.of(readOnly),
          EditorView.editable.of(!readOnly),
          updateListener,
          lang.of([]),
        ],
      }),
      parent: host,
    });
    viewRef.current = view;

    void loadLanguage(langId).then((ext) => {
      if (disposed || !ext) return;
      view.dispatch({ effects: lang.reconfigure(ext as Extension) });
    });

    return () => {
      disposed = true;
      view.destroy();
      viewRef.current = null;
    };
    // Rebuild ONLY when what the view fundamentally is changes. value changes
    // must NOT rebuild (cursor loss); the doc-sync effect below owns those.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [readOnly, langId]);

  // External text changes (reload after 409, or opening another version of the
  // SAME file): replace the doc without rebuilding the view.
  useEffect(() => {
    const view = viewRef.current;
    if (!view) return;
    const cur = view.state.doc.toString();
    if (cur === value) return;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: value } });
  }, [value]);

  return <div ref={hostRef} className="h-full min-h-0" data-testid="codemirror-host" />;
}
