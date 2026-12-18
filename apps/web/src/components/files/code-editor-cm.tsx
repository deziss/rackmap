import { useEffect, useRef } from "react";
import { Compartment, EditorState, type Extension } from "@codemirror/state";
import { EditorView, keymap, drawSelection, highlightActiveLine, lineNumbers, rectangularSelection, highlightActiveLineGutter } from "@codemirror/view";
import { defaultKeymap, history, historyKeymap, indentWithTab } from "@codemirror/commands";
import { syntaxHighlighting, defaultHighlightStyle, bracketMatching, indentOnInput, StreamLanguage } from "@codemirror/language";
import { searchKeymap, highlightSelectionMatches } from "@codemirror/search";
import { basicSetup as cmBasicSetup } from "codemirror";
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

// One theme for the app; keeps the editor visually inside the dark UI.
const appTheme = EditorView.theme({
  "&": { height: "100%", fontSize: "12.5px", backgroundColor: "transparent" },
  ".cm-scroller": { overflow: "auto", fontFamily: "var(--font-mono, ui-monospace, monospace)" },
  ".cm-content": { padding: "8px 0", caretColor: "hsl(var(--foreground))" },
  ".cm-gutters": { backgroundColor: "transparent", borderRight: "1px solid rgb(255 255 255 / 0.08)" },
  ".cm-activeLine": { backgroundColor: "rgb(255 255 255 / 0.04)" },
  ".cm-activeLineGutter": { backgroundColor: "rgb(255 255 255 / 0.06)" },
});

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
    case "ini": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/properties")).properties);
    case "toml": return StreamLanguage.define((await import("@codemirror/legacy-modes/mode/toml")).toml);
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
          syntaxHighlighting(defaultHighlightStyle, { fallback: true }),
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
