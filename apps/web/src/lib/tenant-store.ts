/**
 * The single place the web app remembers "which tenant am I working in".
 *
 * The API resolves a request's tenant from the `x-rackmap-tenant` header
 * (slug or id), falling back to the caller's accessible DEFAULT tenant when
 * the header is absent. So an unset store means exactly "today's behaviour":
 * apiFetch sends no header and a non-MSP install is byte-identical.
 *
 * Only slugs returned by GET /tenants/mine should ever be stored, and
 * apiFetch clears the store automatically when the API rejects the stored
 * tenant (revoked membership, deactivated tenant), so a stale value can
 * never lock the UI out.
 */

export const TENANT_STORAGE_KEY = "rackmap-tenant";

export function getStoredTenant(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return window.localStorage.getItem(TENANT_STORAGE_KEY);
  } catch {
    return null;
  }
}

type Listener = () => void;
const listeners = new Set<Listener>();

/** Subscribe to changes so React components (the switcher) can re-render. */
export function subscribeTenant(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function notify() {
  for (const fn of [...listeners]) fn();
}

export function setStoredTenant(slug: string | null): void {
  if (typeof window === "undefined") return;
  try {
    if (slug === null) window.localStorage.removeItem(TENANT_STORAGE_KEY);
    else window.localStorage.setItem(TENANT_STORAGE_KEY, slug);
  } catch {
    /* private mode: the switcher simply won't persist */
  }
  notify();
}
