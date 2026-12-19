import { useEffect, useMemo, useState } from "react";
import { Skeleton } from "@/components/ui/skeleton";
import { kindOf } from "./kinds";

/**
 * T5-FM-EDIT §6: the editor's mount point. CodeMirror is NEVER imported here —
 * this file stays in the main chunk and `import()`s the heavyweight
 * implementation (codemirror + langs, ~70 kB gz) only when a file is actually
 * opened. Browsing a huge tree must not download an editor it never uses.
 *
 * The fallback while the chunk loads is a real (disabled) <textarea>, not a
 * spinner that hides the file: first paint shows content.
 *
 * No @uiw/react-codemirror: the wrapper would own the exact lifecycle we must
 * control (dirty flags, Ctrl-S keymap, read-only mode flips, language swaps).
 */

export interface CodeEditorProps {
  fileName: string;
  mimeType: string | null;
  /** Current text (current pointer or a historical version; read-only either way). */
  value: string;
  onChange?: (next: string) => void;
  /** Ctrl/Cmd-S anywhere inside the editor. */
  onSave?: () => void;
  readOnly: boolean;
  /** First line for shebang sniffing (#!powershell etc); editor passes it, viewers may omit. */
  firstLine?: string;
}

/**
 * Language pick, extension first (kinds.ts already told the caller the file is
 * editable; here we only refine WHICH grammar). Extension beats shebang only
 * when it maps: `.py` stays python even with a `#!/bin/sh` line (common in
 * mixed repos). Everything below has a real grammar — either a first-party
 * @codemirror/lang-* package or a mode shipped inside @codemirror/legacy-modes
 * (nginx, dockerfile, perl, sql, xml, ruby, php, clike…), which is exactly the
 * ops-config justification for this editor: an nginx.conf must NOT fall back
 * to the properties/ini parser (it rendered nearly monochrome), and a
 * Dockerfile is not shell.
 */
export function languageIdOf(fileName: string, firstLine?: string): string {
  const base = fileName.slice(fileName.lastIndexOf("/") + 1);
  const lowerBase = base.toLowerCase();
  if (lowerBase === "dockerfile" || /^dockerfile\./.test(lowerBase) || /\.dockerfile$/.test(lowerBase)) return "dockerfile";
  const dot = base.lastIndexOf(".");
  // Dotfiles like `.env` have no real extension slot — treat the whole
  // (leading-dot-stripped) name as one so `.env` maps like `prod.env`.
  const ext = dot > 0 ? base.slice(dot + 1).toLowerCase() : dot === 0 && base.length > 1 ? base.slice(1).toLowerCase() : "";
  switch (ext) {
    case "json": case "jsonc": return "json";
    case "yaml": case "yml": return "yaml";
    case "md": case "markdown": return "markdown";
    case "py": return "python";
    case "js": case "mjs": case "cjs": case "jsx": return "javascript";
    case "ts": case "tsx": return "javascript"; // stream parser: TS syntax is a superset for highlighting
    case "html": case "htm": return "html";
    case "xml": case "svg": case "xsl": case "xsd": case "plist": return "xml";
    case "css": case "scss": return "css";
    case "sh": case "bash": case "zsh": case "service": case "sysconfig": case "env": return "shell";
    case "ps1": case "psm1": return "powershell";
    case "ini": case "cfg": case "properties": return "ini";
    case "conf":
      // nginx/apache crams everything into .conf; only obvious nginx files
      // get the nginx grammar (its directives would be invisible to ini).
      if (/nginx/.test(lowerBase)) return "nginx";
      return "ini";
    case "toml": return "toml";
    case "pl": case "pm": return "perl";
    case "rb": return "ruby";
    case "php": return "html"; // no standalone php grammar; markup highlighting beats none
    case "sql": return "sql";
    case "c": case "h": return "c";
    case "go": return "go";
    case "lua": return "lua";
  }
  if (/nginx/.test(lowerBase)) return "nginx"; // extension-less nginx drop-ins
  if (/^(apache2|httpd)/.test(lowerBase)) return "ini";
  if (firstLine?.startsWith("#!")) {
    const s = firstLine.slice(2).toLowerCase();
    if (s.includes("python")) return "python";
    if (s.includes("node")) return "javascript";
    if (s.includes("pwsh") || s.includes("powershell")) return "shell";
    if (s.includes("sh") || s.includes("bash")) return "shell";
  }
  return "text";
}

export function CodeEditor(props: CodeEditorProps) {
  const [impl, setImpl] = useState<{
    Comp: React.ComponentType<CodeEditorProps & { loadLanguage: (id: string) => Promise<unknown> }>;
    loadLanguage: (id: string) => Promise<unknown>;
  } | null>(null);

  useEffect(() => {
    let alive = true;
    // ONE dynamic import: the CM component and its language loader share the
    // lazy chunk, so nothing CM-related can leak into the main bundle.
    void import("./code-editor-cm").then((m) => {
      if (alive) setImpl({ Comp: m.CodeMirrorEditor, loadLanguage: m.loadLanguage });
    });
    return () => {
      alive = false;
    };
  }, []);

  // Guard at the boundary too: if the caller asks for an EDITABLE editor on a
  // kind kinds.ts refuses, that is a wiring bug — render nothing (the pane is
  // responsible for showing its own "no editor for this file" state). Read-
  // only viewers are allowed any text-shaped thing.
  const editableKind = useMemo(() => kindOf(props.fileName, props.mimeType), [props.fileName, props.mimeType]);
  if (!props.readOnly && !editableKind.editable) return null;
  if (!impl) {
    return (
      <div className="flex h-full min-h-40 flex-col gap-2 p-3" data-testid="code-editor-loading">
        <Skeleton className="h-4 w-1/3" />
        <Skeleton className="h-4 w-2/3" />
        <textarea className="pointer-events-none h-full min-h-40 w-full resize-none bg-transparent font-mono text-xs text-muted-foreground" value={props.value.slice(0, 200_000)} readOnly aria-hidden />
      </div>
    );
  }
  return <impl.Comp {...props} loadLanguage={impl.loadLanguage} />;
}
