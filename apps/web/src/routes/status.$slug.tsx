import { useCallback, useEffect, useMemo, useState, type CSSProperties, type ReactNode } from "react";
import { createFileRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import type { PublicComponentDto, PublicStatusPageResponse } from "@inv/shared";
import { Button } from "@/components/ui/button";
import { Skeleton } from "@/components/ui/skeleton";
import { PublicStatusPageError, fetchPublicStatusPage } from "@/lib/status-pages-api";
import { PUBLIC_STATUS_DOT, PUBLIC_STATUS_LABEL } from "@/components/maintenance/maintenance-shared";
import { RackMapLogo } from "@/components/rackmap-logo";
import { useT, useLang } from "@/i18n/LangProvider";
import { fmtDateTime, fmtTime } from "@/i18n/format";
import type { PublicComponentStatus } from "@inv/shared";

/** PUBLIC_STATUS_LABEL keys, for t() lookup with the English map as fallback. */
const STATUS_KEY: Record<PublicComponentStatus, string> = {
  operational: "status.operational",
  degraded: "status.degraded",
  down: "status.down",
  under_maintenance: "status.maintenance",
  unknown: "status.unknown",
};

/**
 * The public status page (T1-4) — outside `_auth`, no session, no cookies.
 *
 * Everything rendered here comes from one anonymous endpoint that composes its
 * payload field by field, so this component physically cannot display a
 * hostname, address, credential or a component the page does not list.
 *
 * The access token: if one arrives in `?token=`, it is moved into
 * sessionStorage and stripped from the URL. That keeps the secret out of browser
 * history, out of `Referer` headers and out of screenshots, while still letting a
 * shared link work on first open.
 */

export const Route = createFileRoute("/status/$slug")({
  component: StatusPageView,
  validateSearch: (search: Record<string, unknown>): { token?: string } =>
    typeof search.token === "string" && search.token.length <= 200 ? { token: search.token } : {},
});

const REFRESH_MS = 60_000;

function storageKey(slug: string) {
  return `rackmap.status.${slug}`;
}

function readToken(slug: string): string | null {
  try {
    return sessionStorage.getItem(storageKey(slug));
  } catch {
    return null;
  }
}

function writeToken(slug: string, token: string | null) {
  try {
    if (token) sessionStorage.setItem(storageKey(slug), token);
    else sessionStorage.removeItem(storageKey(slug));
  } catch {
    /* private mode: a token page then simply needs ?token= each time */
  }
}

function StatusPageView() {
  const t = useT();
  const { slug } = Route.useParams();
  const { token: queryToken } = Route.useSearch();
  const [token, setToken] = useState<string | null>(() => readToken(slug));

  // Lift the token out of the address bar as soon as we mount.
  useEffect(() => {
    if (!queryToken) return;
    writeToken(slug, queryToken);
    setToken(queryToken);
    window.history.replaceState({}, "", `/status/${encodeURIComponent(slug)}`);
  }, [slug, queryToken]);

  const { data, error, isLoading, isFetching, refetch } = useQuery<PublicStatusPageResponse, PublicStatusPageError>({
    queryKey: ["public-status", slug, token ?? ""],
    queryFn: () => fetchPublicStatusPage(slug, token),
    retry: false,
    refetchInterval: REFRESH_MS,
  });

  /** A visitor who came through someone else's link can leave the secret behind. */
  const clearToken = useCallback(() => {
    writeToken(slug, null);
    setToken(null);
  }, [slug]);

  if (isLoading && !data) {
    return (
      <Shell>
        <Skeleton className="h-8 w-64" />
        <Skeleton className="h-24 w-full" />
        <Skeleton className="h-40 w-full" />
      </Shell>
    );
  }

  if (!data) {
    const notFound = error?.status === 404;
    // (t is provided above via useT in StatusPageView)
    return (
      <Shell>
        <div className="rounded-xl border border-white/10 bg-white/5 p-8 text-center space-y-3">
          <h1 className="text-lg font-semibold">{notFound ? t("status.pub_not_found") : t("status.pub_unavailable")}</h1>
          <p className="text-sm text-muted-foreground max-w-md mx-auto">
            {notFound
              ? t("status.pub_not_found_desc")
              : (error?.message ?? t("status.pub_load_error"))}
          </p>
          {token && (
            <Button size="sm" variant="outline" onClick={clearToken}>
              {t("status.pub_forget_token")}
            </Button>
          )}
          <Button size="sm" variant="ghost" onClick={() => refetch()}>
            {t("status.btn_retry")}
          </Button>
        </div>
      </Shell>
    );
  }

  return (
    <Shell>
      <Header page={data} refreshing={isFetching} onRefresh={() => refetch()} />
      <MaintenanceBanners page={data} />
      <AcknowledgedNotes page={data} />
      <div className="space-y-3">
        {data.components.map((c) => (
          <ComponentRow key={c.name} component={c} page={data} />
        ))}
      </div>
      <Footer page={data} hasToken={!!token} onForget={clearToken} />
    </Shell>
  );
}

function Shell({ children }: { children: ReactNode }) {
  return (
    <div className="min-h-screen bg-[#0b1020] text-slate-100 antialiased">
      <div className="mx-auto max-w-3xl px-4 py-10 space-y-5">{children}</div>
    </div>
  );
}

function Header({ page, refreshing, onRefresh }: { page: PublicStatusPageResponse; refreshing: boolean; onRefresh: () => void }) {
  const { t, locale } = useLang();
  const overall = page.overall;
  const label = t(STATUS_KEY[overall]) || PUBLIC_STATUS_LABEL[overall];
  const tone =
    overall === "operational"
      ? "bg-emerald-500/15 border-emerald-500/30 text-emerald-300"
      : overall === "under_maintenance"
        ? "bg-sky-500/15 border-sky-500/30 text-sky-300"
        : overall === "degraded"
          ? "bg-amber-500/15 border-amber-500/30 text-amber-300"
          : overall === "down"
            ? "bg-red-500/15 border-red-500/30 text-red-300"
            : "bg-white/5 border-white/10 text-slate-300";

  const brand = page.accentColor ?? undefined;
  const cardStyle: CSSProperties | undefined = brand ? { boxShadow: `inset 3px 0 0 ${brand}` } : undefined;

  return (
    <header className="space-y-4">
      <div className="flex items-center justify-between gap-3">
        <div className="flex items-center gap-2.5 min-w-0">
          {page.logoUrl ? (
            <img src={page.logoUrl} alt="" className="h-7 w-7 rounded object-contain" onError={(e) => ((e.target as HTMLImageElement).style.display = "none")} />
          ) : (
            <RackMapLogo className="h-6 w-6" />
          )}
          <h1 className="text-lg font-semibold truncate">{page.name}</h1>
        </div>
        <button onClick={onRefresh} className="text-[11px] text-slate-400 hover:text-slate-200 transition-colors" title={t("status.refresh")}>
          {refreshing ? t("status.refreshing") : t("status.updated_at", { vars: { time: fmtTime(locale, page.generatedAt, "medium") } })}
        </button>
      </div>

      <div className={`rounded-xl border px-5 py-4 pl-6 ${tone}`} style={cardStyle}>
        <div className="flex items-center gap-2.5">
          <span className={`h-2.5 w-2.5 rounded-full ${PUBLIC_STATUS_DOT[overall]} ${overall === "operational" ? "" : "animate-pulse"}`} />
          <span className="text-base font-semibold">{page.headline ?? label}</span>
        </div>
        {page.description && <p className="mt-1.5 text-sm text-slate-300/80">{page.description}</p>}
      </div>
    </header>
  );
}

function MaintenanceBanners({ page }: { page: PublicStatusPageResponse }) {
  const { t, locale } = useLang();
  if (page.maintenance.length === 0) return null;
  return (
    <div className="space-y-2">
      {page.maintenance.map((m, i) => (
        <div key={`${m.name}-${i}`} className="rounded-xl border border-sky-500/25 bg-sky-500/10 px-5 py-4">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="text-sm font-semibold text-sky-200">{m.name}</span>
            <span className="text-[11px] uppercase tracking-wide text-sky-300/70">
              {m.state === "scheduled" ? t("status.mw_scheduled") : t("status.mw_in_progress")}
            </span>
            <span className="ml-auto text-xs text-sky-200/70">
              {m.state === "scheduled"
                ? t("status.mw_starts", { vars: { time: fmtDateTime(locale, m.startsAt, { timeStyle: "medium" }) } })
                : t("status.mw_until", { vars: { time: fmtDateTime(locale, m.endsAt, { timeStyle: "medium" }) } })}
            </span>
          </div>
          {m.description && <p className="mt-1.5 text-sm text-sky-100/80">{m.description}</p>}
          {m.affects.length > 0 && <p className="mt-1 text-xs text-sky-200/60">{t("status.mw_affects", { vars: { list: m.affects.join(", ") } })}</p>}
        </div>
      ))}
    </div>
  );
}

function AcknowledgedNotes({ page }: { page: PublicStatusPageResponse }) {
  const { t, locale } = useLang();
  if (page.acknowledged.length === 0) return null;
  return (
    <div className="rounded-xl border border-amber-500/25 bg-amber-500/10 px-5 py-3.5">
      <p className="text-sm font-semibold text-amber-200">{t("status.aware")}</p>
      <ul className="mt-1 space-y-0.5">
        {page.acknowledged.map((a, i) => (
          <li key={`${a.component}-${i}`} className="text-xs text-amber-100/80">
            {t("status.worked_on", { vars: { component: a.component, time: fmtDateTime(locale, a.acknowledgedAt, { timeStyle: "medium" }) } })}
          </li>
        ))}
      </ul>
    </div>
  );
}

function ComponentRow({ component: c, page }: { component: PublicComponentDto; page: PublicStatusPageResponse }) {
  const t = useT();
  return (
    <div className="rounded-xl border border-white/10 bg-white/[0.03] px-5 py-4">
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className={`h-2.5 w-2.5 rounded-full ${PUBLIC_STATUS_DOT[c.status]}`} />
        <span className="font-medium">{c.name}</span>
        {c.description && <span className="text-xs text-slate-400 truncate">{c.description}</span>}
        <span className="ml-auto text-xs text-slate-400">{t(STATUS_KEY[c.status]) || PUBLIC_STATUS_LABEL[c.status]}</span>
      </div>

      {(page.showUptime || page.showHistory) && (
        <div className="mt-3 flex flex-wrap items-end gap-4">
          {page.showUptime && (
            <div className="text-xs text-slate-400">
              {c.hasData ? (
                <span className="text-sm font-semibold text-slate-200 tabular-nums">{c.uptimePercent.toFixed(2)}%</span>
              ) : (
                <span className="text-slate-500">—</span>
              )}{" "}
              {t("status.uptime_window", { vars: { n: page.historyDays } })}
            </div>
          )}
          {page.showSsl && c.ssl && (
            <div className="text-xs text-slate-400">
              {t("status.certificate")}{" "}
              <span className={c.ssl.valid ? (c.ssl.daysRemaining !== null && c.ssl.daysRemaining <= 14 ? "text-amber-300" : "text-emerald-300") : "text-red-300"}>
                {c.ssl.valid ? (c.ssl.daysRemaining === null ? t("status.cert_valid") : t("status.cert_valid_days", { vars: { n: c.ssl.daysRemaining } })) : t("status.cert_invalid")}
              </span>
            </div>
          )}
        </div>
      )}

      {page.showHistory && c.history.length > 0 && <HistoryBars component={c} />}
    </div>
  );
}

/**
 * One bar per calendar day. A day that contains both downtime and maintenance
 * arrives as two segments, so segments are summed per date rather than assumed
 * to be one-per-day.
 *
 * Every day the page publishes is drawn. Truncating to a fixed bar count would
 * quietly contradict the "90 days"/"365 days" figure printed beside it, so a
 * long window scrolls instead of lying.
 */
function HistoryBars({ component: c }: { component: PublicComponentDto }) {
  const days = useMemo(() => {
    const byDay = new Map<string, { up: number; maintenance: number; down: number }>();
    for (const seg of c.history) {
      const cur = byDay.get(seg.day) ?? { up: 0, maintenance: 0, down: 0 };
      cur.up += seg.upMinutes;
      cur.maintenance += seg.maintenanceMinutes;
      const accounted = seg.upMinutes + seg.maintenanceMinutes;
      cur.down += Math.max(0, 1440 - accounted);
      byDay.set(seg.day, cur);
    }
    return [...byDay.entries()].sort(([a], [b]) => a.localeCompare(b));
  }, [c.history]);

  // Oldest day first: bars and labels both read left→right as oldest→newest.
  const start = days.length ? days[0]![0] : null;
  const end = days.length ? days[days.length - 1]![0] : null;

  return (
    <div className="mt-3">
      <div className="flex items-end gap-px h-8 overflow-x-auto">
        {days.map(([day, v]) => {
          const upPct = (v.up / 1440) * 100;
          const mtPct = (v.maintenance / 1440) * 100;
          const downPct = (v.down / 1440) * 100;
          return (
            <div
              key={day}
              className="flex-1 min-w-[3px] rounded-[1px] overflow-hidden bg-white/5 flex flex-col-reverse"
              title={`${day} · ${upPct.toFixed(1)}% up${mtPct > 0 ? ` · ${mtPct.toFixed(1)}% maintenance` : ""}${downPct > 0.1 ? ` · ${downPct.toFixed(1)}% down` : ""}`}
            >
              <div className="bg-emerald-500" style={{ height: `${upPct}%` }} />
              <div className="bg-sky-400" style={{ height: `${mtPct}%` }} />
              <div className="bg-red-500" style={{ height: `${downPct}%` }} />
            </div>
          );
        })}
      </div>
      <div className="mt-1 flex justify-between text-[10px] text-slate-500">
        <span>{start}</span>
        <span>{end === start ? "" : end}</span>
      </div>
    </div>
  );
}

function Footer({ page, hasToken, onForget }: { page: PublicStatusPageResponse; hasToken: boolean; onForget: () => void }) {
  const t = useT();
  const hasMaintenanceMinute = page.components.some((c) => c.history.some((h) => h.maintenanceMinutes > 0));
  return (
    <footer className="pt-2 space-y-2">
      {hasMaintenanceMinute && (
        <p className="text-[11px] text-slate-500">
          {t("status.mt_hint")}
        </p>
      )}
      <div className="flex items-center justify-between text-[11px] text-slate-500">
        {/* T4-MSP white-label: the tenant's brand line replaces the RackMap credit. */}
        <span>{page.brand ?? "RackMap"}</span>
        {hasToken && (
          <button onClick={onForget} className="hover:text-slate-300 transition-colors">
            {t("status.forget_link")}
          </button>
        )}
      </div>
    </footer>
  );
}
