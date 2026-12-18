/**
 * fm-view — the selection model shared by the list and gallery views.
 *
 * Owned by fm-view by design (T5-FM-VIEW §2): `fm-ops`'s mutation dialogs
 * (copy/move/delete/compress) consume this shape through the `onSelection`
 * callback the browser passes down, so ops never needs to touch selection
 * internals. Pure data + pure transitions so it unit-tests without React.
 */
import type { VfsEntry } from "@/lib/files-api";

export interface FileSelection {
  /** Stable keys: `entry.path` (NFC, root-relative). Directories included. */
  paths: string[];
  /** Fast membership for list rendering. */
  has(path: string): boolean;
  count: number;
}

export function emptySelection(): FileSelection {
  const paths: string[] = [];
  return {
    paths,
    has: (p) => paths.includes(p),
    get count() {
      return paths.length;
    },
  };
}

export function selectionOf(paths: Iterable<string>): FileSelection {
  const set = new Set(paths);
  const list = [...set];
  return { paths: list, has: (p) => set.has(p), count: list.length };
}

export function toggleInSelection(sel: FileSelection, path: string): FileSelection {
  const next = new Set(sel.paths);
  if (next.has(path)) next.delete(path);
  else next.add(path);
  return selectionOf(next);
}

/** Shift-click: select the contiguous anchor..target slice of the visible list. */
export function rangeInSelection(
  sel: FileSelection,
  entries: Pick<VfsEntry, "path">[],
  anchorPath: string | null,
  targetPath: string,
): FileSelection {
  if (!anchorPath) return toggleInSelection(sel, targetPath);
  const paths = entries.map((e) => e.path);
  const a = paths.indexOf(anchorPath);
  const b = paths.indexOf(targetPath);
  if (a === -1 || b === -1) return toggleInSelection(sel, targetPath);
  const [lo, hi] = a <= b ? [a, b] : [b, a];
  return selectionOf([...sel.paths, ...paths.slice(lo, hi + 1)]);
}

export function selectAllIn(entries: Pick<VfsEntry, "path">[]): FileSelection {
  return selectionOf(entries.map((e) => e.path));
}

export function clearSelection(): FileSelection {
  return selectionOf([]);
}
