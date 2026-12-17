import { useQuery } from "@tanstack/react-query";
import { formatDistanceToNow } from "date-fns";
import { Wrench } from "lucide-react";
import type { MaintenanceWindowDto, PublicComponentStatus, QuietHoursEntry } from "@inv/shared";
import { Badge } from "@/components/ui/badge";
import { describeCronSchedule } from "@/components/cron/cron-describe";
import { fetchMe, systemKeys } from "@/lib/queries";
import { maintenanceKeys, fetchActiveMaintenance } from "@/lib/maintenance-api";
import { cn } from "@/lib/utils";

/** Shared bits for the maintenance, escalation and status-page screens. */

export function useMaintenancePermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return {
    canReadWindows: !!can["maintenanceWindow.read"],
    canCreateWindow: !!can["maintenanceWindow.create"],
    canUpdateWindow: !!can["maintenanceWindow.update"],
    canDeleteWindow: !!can["maintenanceWindow.delete"],
    canAcknowledge: !!can["maintenanceWindow.acknowledge"],
    canReadEscalation: !!can["escalationPolicy.read"],
    canCreateEscalation: !!can["escalationPolicy.create"],
    canUpdateEscalation: !!can["escalationPolicy.update"],
    canDeleteEscalation: !!can["escalationPolicy.delete"],
    canReadStatusPage: !!can["statusPage.read"],
    canCreateStatusPage: !!can["statusPage.create"],
    canUpdateStatusPage: !!can["statusPage.update"],
    canDeleteStatusPage: !!can["statusPage.delete"],
  };
}

/** Instant → "in 3 hours" / "5 minutes ago", tolerant of null. */
export function relTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  try {
    return formatDistanceToNow(new Date(iso), { addSuffix: true });
  } catch {
    return "—";
  }
}

export function fmtDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" });
}

/** "2 h 30 min" for the duration column. */
export function fmtDurationMinutes(mins: number | null | undefined): string {
  if (mins === null || mins === undefined) return "—";
  if (mins < 60) return `${mins} min`;
  const h = Math.floor(mins / 60);
  const m = mins % 60;
  if (h < 24) return m ? `${h} h ${m} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return `${d} d ${h % 24} h`;
}

/**
 * The single label used everywhere a window's schedule is shown, so the list,
 * the detail row and the status page agree about what "every Sunday 03:00" means.
 */
export function describeWindowSchedule(w: Pick<MaintenanceWindowDto, "kind" | "recurrence" | "timezone">): string {
  if (w.kind === "one_off") return "One-off";
  if (!w.recurrence) return "Recurring";
  const human = describeCronSchedule(w.recurrence);
  return `${human ?? w.recurrence} (${w.timezone})`;
}

export function WindowStateBadge({ window: w }: { window: MaintenanceWindowDto }) {
  if (!w.enabled) return <Badge variant="secondary">Disabled</Badge>;
  if (w.currentlyActive) {
    return (
      <Badge variant="warning" className="gap-1">
        <span className="h-1.5 w-1.5 rounded-full bg-amber-400 animate-pulse" />
        Active
      </Badge>
    );
  }
  return <Badge variant="outline">{w.nextStartsAt ? `Next ${relTime(w.nextStartsAt)}` : "Idle"}</Badge>;
}

export function MaintenanceBadge({ className, endsAt }: { className?: string; endsAt?: string | null }) {
  return (
    <Badge
      variant="warning"
      className={cn("gap-1 text-[10px] px-1.5 py-0", className)}
      title={endsAt ? `Ends ${fmtDateTime(endsAt)}` : undefined}
    >
      <Wrench className="h-3 w-3" />
      Maintenance
    </Badge>
  );
}

/**
 * Site-wide banner: one query for the whole app, so the banner stays cheap no
 * matter how many servers sit inside a window.
 */
export function ActiveMaintenanceBanner() {
  const { data } = useQuery({
    queryKey: maintenanceKeys.active,
    queryFn: fetchActiveMaintenance,
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  const items = data?.items ?? [];
  if (items.length === 0) return null;

  const soonest = items.reduce((a, b) => (a.endsAt <= b.endsAt ? a : b), items[0]);
  return (
    <div className="rounded-lg border border-amber-500/30 bg-amber-500/10 px-4 py-2.5 text-sm text-amber-200 flex flex-wrap items-center gap-x-3 gap-y-1">
      <span className="flex items-center gap-2 font-medium">
        <Wrench className="h-4 w-4 shrink-0" />
        {items.length === 1 ? "Maintenance in progress" : `${items.length} maintenance windows active`}
      </span>
      <span className="text-amber-200/80 truncate max-w-md">{items.map((i) => i.name).join(", ")}</span>
      <span className="ml-auto text-xs text-amber-200/60 whitespace-nowrap">
        Alerts suppressed until {fmtDateTime(soonest.endsAt)}
      </span>
    </div>
  );
}

/**
 * Which active windows cover this server or service, right now. Derived from the
 * site-wide active-windows query so a list of 500 rows costs one request, not 500.
 */
export function useMaintenanceFor(kind: "server" | "service", id: number | null | undefined) {
  const { data } = useQuery({
    queryKey: maintenanceKeys.active,
    queryFn: fetchActiveMaintenance,
    staleTime: 30_000,
    refetchInterval: 60_000,
    enabled: id != null,
  });
  const covering = (data?.items ?? []).filter(
    (w) => w.coversEverything || (kind === "server" ? w.serverIds : w.serviceIds).includes(id ?? -1),
  )[0];
  return {
    underMaintenance: !!covering,
    windowName: covering?.name ?? null,
    endsAt: covering?.endsAt ?? null,
  };
}

export const PUBLIC_STATUS_LABEL: Record<PublicComponentStatus, string> = {
  operational: "Operational",
  degraded: "Degraded performance",
  down: "Major outage",
  under_maintenance: "Under maintenance",
  unknown: "No recent data",
};

export const PUBLIC_STATUS_DOT: Record<PublicComponentStatus, string> = {
  operational: "bg-emerald-500",
  degraded: "bg-amber-400",
  down: "bg-red-500",
  under_maintenance: "bg-sky-400",
  unknown: "bg-slate-500",
};

/**
 * Renders quiet hours compactly ("Mon–Fri 22:00–07:00") and never throws on a
 * stored value the schema has since tightened.
 */
export function describeQuietHours(entries: QuietHoursEntry[] | null | undefined, timezone: string): string | null {
  if (!entries?.length) return null;
  const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const parts = entries.map((e) => {
    const days = e.days && e.days.length && e.days.length < 7 ? e.days.map((d) => DAYS[d] ?? "?").join(",") : "Every day";
    return `${days} ${e.start}–${e.end}`;
  });
  return `${parts.join(", ")} (${timezone})`;
}

/** <input type="datetime-local"> wants local wall time without a timezone suffix. */
export function toLocalInputValue(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** And gives back a real UTC instant, honouring the browser's zone. */
export function fromLocalInputValue(value: string): string | null {
  if (!value) return null;
  const d = new Date(value);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
