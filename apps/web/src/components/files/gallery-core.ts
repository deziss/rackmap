/**
 * fm-view — the pure decisions behind the gallery grid, extracted so they are
 * testable in the node environment this repo's web tests run in (no jsdom by
 * design; see apps/web/vitest.config.ts). gallery.tsx imports ALL of this and
 * adds only markup.
 */
import type { VfsEntry } from "@/lib/files-api";

/** Hard ceiling on simultaneous preview fetches per mounted page (§2). */
export const GALLERY_MAX_INFLIGHT = 24;

/** Only images preview here: fetching mp4 bodies for thumbnails is the exact
 * failure mode §2 forbids. Everything else stays kind-icon + badge. */
const THUMBNAIL_KINDS: ReadonlySet<string> = new Set(["image"]);

export function wantsThumbnail(entry: VfsEntry, kind: string): boolean {
  return entry.type === "file" && THUMBNAIL_KINDS.has(kind) && !entry.virtualDir && !entry.symlink;
}

/** IEC sizes for gallery/lightbox captions (browser.tsx uses fmtBytes; both stay honest). */
export function fmtSize(n: number | null): string {
  if (n == null) return "—";
  if (n < 1024) return `${n} B`;
  const u = ["KiB", "MiB", "GiB", "TiB"];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < u.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v.toFixed(v >= 100 ? 0 : 1)} ${u[i]}`;
}

/* ── module-wide in-flight budget: ≤24 concurrent previews across ALL cards ─ */
let inFlight = 0;
export function budgetTry(): boolean {
  if (inFlight >= GALLERY_MAX_INFLIGHT) return false;
  inFlight++;
  return true;
}
export function budgetRelease(): void {
  inFlight = Math.max(0, inFlight - 1);
}
/** test seam */
export function budgetReset(): void {
  inFlight = 0;
}
