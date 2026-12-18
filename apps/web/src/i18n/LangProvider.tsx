/**
 * <LangProvider> — the React side of i18n (T4-i18n).
 *
 * Mounted once in main.tsx around RouterProvider. It owns the effective
 * locale: localStorage echo → /me profile → navigator → en (see locale.ts),
 * writes `document.documentElement.lang` for correctness (screen readers,
 * font shaping), mirrors the active value into t.ts for imperative call
 * sites, and exposes `setLocale`, which:
 *
 *   1. writes the per-user localStorage echo (effective immediately),
 *   2. PATCHes /me/locale so the choice follows the account (fire-and-log —
 *      a failed persist must never trap the user in the wrong language),
 *   3. updates the `systemKeys.me` query cache so nothing refetches/stale-
 *      flashes, and
 *   4. passes the resolved Intl locale down; components re-render via context.
 *
 * The session user id is read with authClient.useSession(); on unauthenticated
 * pages (login, public status) there is no user, so resolution skips the
 * storage echo and follows navigator — still a real choice, just not
 * account-bound.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import type { ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { systemKeys, updateMeLocale } from "@/lib/queries";
import type { MeResponse } from "@/lib/queries";
import { toast } from "sonner";
import type { SupportedLocale } from "@inv/shared";
import {
  clearStoredLocale,
  resolveBrowserLocale,
  writeStoredLocale,
  type Browser,
} from "./locale";
import { setActiveLocale, translate, type Translate } from "./t";

interface LangContextValue {
  locale: SupportedLocale;
  /** "Auto (browser)" vs an explicit choice — for the switcher's labels. */
  explicit: boolean;
  debug: boolean;
  t: Translate;
  /** Persist a new UI language. `null` = back to "Auto". */
  setLocale: (next: SupportedLocale | null) => void;
}

const LangContext = createContext<LangContextValue | null>(null);

/**
 * One-shot resolve before first render: the localStorage echo for the current
 * session cookie is not awaitable here without delaying paint, so the initial
 * pass uses whatever user id authClient can answer synchronously from its
 * cached tab state; the provider then re-resolves when the session arrives.
 */
export function LangProvider({
  children,
  browser,
}: {
  children: ReactNode;
  /** Inject a fake in tests; production uses the real one. */
  browser?: Browser;
}) {
  const { data: session } = authClient.useSession();
  const userId = session?.user?.id ?? null;
  const qc = useQueryClient();

  // /me is the profile source; read the currently cached answer if it exists.
  const [profileLocale, setProfileLocale] = useState<string | null>(null);

  // Adopt the profile value once /me has answered, without stomping a fresher
  // local echo: resolution order handles that (storage beats profile).
  useEffect(() => {
    if (!userId) return;
    let cancelled = false;
    qc.ensureQueryData<MeResponse>({ queryKey: systemKeys.me })
      .then((me) => {
        if (!cancelled) setProfileLocale(me?.locale ?? null);
      })
      .catch(() => {
        /* /me failure: browser fallback is still a good default */
      });
    return () => {
      cancelled = true;
    };
  }, [qc, userId]);

  const { locale, explicit, debug } = useMemo(() => {
    const r = resolveBrowserLocale({ userId, profileLocale, browser });
    return r;
  }, [userId, profileLocale, browser]);

  useEffect(() => {
    setActiveLocale(locale, debug);
  }, [locale, debug]);

  const setLocale = useCallback(
    (next: SupportedLocale | null) => {
      if (userId) {
        if (next === null) clearStoredLocale(browser, userId);
        else writeStoredLocale(browser, userId, next);
      }
      setProfileLocale(next);
      // Keep the cached /me projection honest so other readers agree.
      qc.setQueryData<MeResponse>(systemKeys.me, (prev) =>
        prev ? { ...prev, locale: next } : prev,
      );
      // Resolve now what the UI will show, so the failure toast below is
      // localised in the language the user just switched to, not the old one.
      const lang = next ?? resolveBrowserLocale({ userId, profileLocale: null, browser }).locale;
      updateMeLocale(next).catch(() => {
        // Imperative toast outside the render tree: no context access here.
        toast.error(translate(lang, "settings.locale_save_failed"));
      });
    },
    [qc, userId, browser],
  );

  const value = useMemo<LangContextValue>(() => {
    return {
      locale,
      explicit,
      debug,
      t: (key, opts) => translate(locale, key, opts),
      setLocale,
    };
  }, [locale, explicit, debug, setLocale]);

  return <LangContext.Provider value={value}>{children}</LangContext.Provider>;
}

export function useLang(): LangContextValue {
  const ctx = useContext(LangContext);
  if (!ctx) throw new Error("useLang must be used inside <LangProvider>");
  return ctx;
}

/** The translate function bound to the active locale (re-renders on change). */
export function useT(): Translate {
  return useLang().t;
}

/** Resolve once outside React (e.g. before hydration, for document.lang). */
export function initialLocaleFor(userId: string | null, browser?: Browser): SupportedLocale {
  return resolveBrowserLocale({ userId, profileLocale: null, browser }).locale;
}
