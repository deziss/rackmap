import { useState } from "react";
import { Link, useMatchRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { apiFetch } from "@/lib/api";
import { fetchMe, systemKeys } from "@/lib/queries";
import { fetchPendingRunbookApprovals, runbookKeys } from "@/lib/runbooks-api";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "@/components/theme-toggle";
import { LangSwitcher } from "@/components/lang-switcher";
import { useT } from "@/i18n/LangProvider";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { RackMapLogo } from "@/components/rackmap-logo";
import { BarChart3, Building2, CalendarClock, ChevronLeft, ChevronRight, Clock, CloudSync, Cpu, FileBarChart2, FileClock, FolderTree, GitCompareArrows, Globe, HeartPulse, KeyRound, LayoutDashboard, List, Lock, LogOut, MonitorDot, PackageCheck, PhoneCall, PlayCircle, Radar, Scale, SendToBack, Server, ServerCog, Settings, Shield, ShieldCheck, Sparkles, Terminal, TimerReset, TrendingUp, Users, Webhook, Wrench } from "lucide-react";

interface User {
  id: string;
  name: string;
  email: string;
  role?: string | null;
}

interface SidebarProps {
  user: User;
}

type NavPath =
  | "/"
  | "/servers"
  | "/racks"
  | "/services"
  | "/ssl"
  | "/lookups"
  | "/ssh"
  | "/access-requests"
  | "/users"
  | "/audit"
  | "/reports"
  | "/security"
  | "/settings"
  | "/portal"
  | "/heartbeats"
  | "/runbooks"
  | "/patches"
  | "/containers"
  | "/drift"
  | "/compliance"
  | "/access-grants"
  | "/gpu"
  | "/maintenance"
  | "/escalation"
  | "/status-pages"
  | "/webhooks"
  | "/netbox"
  | "/ssh-ca"
  | "/ssh-sessions"
  | "/rotation"
  | "/forecasts"
  | "/scheduled-reports"
  | "/discovery"
  | "/cloud-sync"
  | "/files"
  | "/files/jobs"
  | "/authentication"
  | "/tenants";

interface NavItem {
  to: NavPath;
  /** i18n key (see apps/web/src/i18n/locales/en.json); rendered via t(labelKey). */
  labelKey: string;
  icon: React.ComponentType<{ className?: string }>;
  roles?: string[];
  /**
   * `/me` permission key (see `can` in lib/queries.ts fetchMe). Used instead of
   * `roles` where the page itself is gated by a permission rather than by a role,
   * so the nav entry and the page's own gate can never disagree. Hidden until
   * `/me` has answered, like the page's own "loaded" check.
   */
  permission?: string;
}

interface NavSection {
  /** i18n key for the section header; undefined = no header (first section). */
  titleKey?: string;
  items: NavItem[];
}

const navSections: NavSection[] = [
  {
    items: [
      { to: "/", labelKey: "nav.item_dashboard", icon: LayoutDashboard },
    ],
  },
  {
    titleKey: "nav.section_infrastructure",
    items: [
      { to: "/servers", labelKey: "nav.item_servers", icon: Server },
      { to: "/racks", labelKey: "nav.item_racks", icon: ServerCog, permission: "rack.read" },
      { to: "/services", labelKey: "nav.item_services", icon: Globe },
      { to: "/ssl", labelKey: "nav.item_ssl", icon: Lock },
      { to: "/ssh", labelKey: "nav.item_ssh", icon: Terminal, roles: ["admin"] },
      { to: "/ssh-ca", labelKey: "nav.item_ssh_ca", icon: ShieldCheck, permission: "sshCa.read" },
      { to: "/ssh-sessions", labelKey: "nav.item_ssh_sessions", icon: FileClock, permission: "sshSession.read" },
      // T1-2 credential rotation. Permission-gated (not role-gated) so the entry
      // and the page's own rotation.read check can never disagree.
      { to: "/rotation", labelKey: "nav.item_rotation", icon: KeyRound, permission: "rotation.read" },
    ],
  },
  {
    titleKey: "nav.section_automation",
    items: [
      { to: "/runbooks", labelKey: "nav.item_runbooks", icon: PlayCircle, roles: ["admin", "editor"] },
      { to: "/heartbeats", labelKey: "nav.item_heartbeats", icon: HeartPulse },
      { to: "/patches", labelKey: "nav.item_patches", icon: PackageCheck, roles: ["admin", "editor"] },
      { to: "/drift", labelKey: "nav.item_drift", icon: GitCompareArrows, roles: ["admin", "editor"] },
      { to: "/compliance", labelKey: "nav.item_compliance", icon: Scale, permission: "compliance.read" },
      { to: "/gpu", labelKey: "nav.item_gpu", icon: Cpu },
      // Permission-gated rather than role-gated, so this entry and the page's own
      // forecast:read check can never disagree (see NavItem.permission).
      { to: "/forecasts", labelKey: "nav.item_forecasts", icon: TrendingUp, permission: "forecast.read" },
      { to: "/access-grants", labelKey: "nav.item_access_grants", icon: TimerReset, roles: ["admin", "editor"] },
      // T3-C onboarding pair. Both are permission-gated (not role-gated) so the
      // entry and each page's own gate cannot disagree — and both families are
      // admin-only by policy, which is exactly why the permission key, not the
      // role label, is the honest test here.
      { to: "/discovery", labelKey: "nav.item_discovery", icon: Radar, permission: "discovery.read" },
      { to: "/cloud-sync", labelKey: "nav.item_cloud_sync", icon: CloudSync, permission: "cloudSync.read" },
      // Files (T5): the flag, not a permission, decides visibility — a viewer
      // with file.read should SEE the entry, and an install without the
      // feature must not show a dead link. filesEnabled is always present in
      // /me (false when off), so a plain falsy check is the honest test.
      { to: "/files", labelKey: "nav.item_files", icon: FolderTree, permission: "file.read" },
      // T5-FM-JOBS: same philosophy as /files — the flag hides an install that
      // has no backups at all; file.read shows the list to viewers (a failed
      // nightly backup is exactly what an on-call viewer must be able to open).
      { to: "/files/jobs", labelKey: "nav.item_files_jobs", icon: CalendarClock, permission: "file.read" },
    ],
  },
  {
    titleKey: "nav.section_alerting",
    items: [
      { to: "/maintenance", labelKey: "nav.item_maintenance", icon: Wrench, permission: "maintenanceWindow.read" },
      { to: "/escalation", labelKey: "nav.item_escalation", icon: PhoneCall, permission: "escalationPolicy.read" },
      { to: "/status-pages", labelKey: "nav.item_status_pages", icon: MonitorDot, permission: "statusPage.read" },
      { to: "/webhooks", labelKey: "nav.item_webhooks", icon: Webhook, permission: "webhook.read" },
      { to: "/netbox", labelKey: "nav.item_netbox", icon: SendToBack, permission: "netbox.read" },
    ],
  },
  {
    titleKey: "nav.section_management",
    items: [
      { to: "/lookups", labelKey: "nav.item_lookups", icon: List, roles: ["admin", "editor"] },
      { to: "/access-requests", labelKey: "nav.item_access_requests", icon: KeyRound, roles: ["admin"] },
      { to: "/users", labelKey: "nav.item_users", icon: Users, roles: ["admin"] },
      // MSP console. Gated twice on purpose: the permission keeps non-admins
      // out, and mspEnabled (present in /me ONLY when the licence flag is on,
      // undefined otherwise) hides the entry entirely on non-MSP installs.
      { to: "/tenants", labelKey: "nav.item_tenants", icon: Building2, permission: "tenant.read" },
    ],
  },
  {
    titleKey: "nav.section_observability",
    items: [
      // `/reports` is the audit-log PDF view; the scheduled-reports feature
      // (T2-5) is permission-gated rather than role-gated, so the entry and the
      // page's own report:read check can never disagree. Labels disambiguate.
      { to: "/scheduled-reports", labelKey: "nav.item_reports", icon: FileBarChart2, permission: "report.read" },
      { to: "/reports", labelKey: "nav.item_audit_reports", icon: BarChart3, roles: ["admin"] },
      { to: "/audit", labelKey: "nav.item_audit_log", icon: Clock, roles: ["admin"] },
      { to: "/authentication", labelKey: "nav.item_authentication", icon: ShieldCheck, roles: ["admin"] },
      { to: "/security", labelKey: "nav.item_security", icon: Shield },
      { to: "/settings", labelKey: "nav.item_settings", icon: Settings },
      { to: "/portal", labelKey: "nav.item_portal", icon: Sparkles },
    ],
  },
];

export function Sidebar({ user }: SidebarProps) {
  const matchRoute = useMatchRoute();
  const t = useT();
  const role = user.role ?? "viewer";

  const [collapsed, setCollapsed] = useState(() =>
    typeof window !== "undefined" && localStorage.getItem("sidebar-collapsed") === "true"
  );

  const { data: pendingData } = useQuery({
    queryKey: ["access-requests", "pending-count"],
    queryFn: () => apiFetch<{ count: number }>("/api/v1/access-requests/pending-count"),
    enabled: role === "admin",
    refetchInterval: 30_000,
  });

  const { data: me } = useQuery({
    queryKey: systemKeys.me,
    queryFn: fetchMe,
    staleTime: 5 * 60 * 1000,
  });

  const { data: runbookPending } = useQuery({
    queryKey: runbookKeys.pendingCount,
    queryFn: fetchPendingRunbookApprovals,
    enabled: !!me?.can?.["runbook.approve"],
    refetchInterval: 30_000,
  });

  function toggleCollapse() {
    setCollapsed((v) => {
      const next = !v;
      localStorage.setItem("sidebar-collapsed", String(next));
      return next;
    });
  }

  async function handleLogout() {
    await authClient.signOut();
    window.location.href = "/login";
  }

  const w = collapsed ? "w-14" : "w-56";

  return (
    <aside
      className={cn(
        "print:hidden flex shrink-0 flex-col border-r border-sidebar-border bg-sidebar/90 backdrop-blur-xl transition-all duration-200",
        w,
      )}
    >
      {/* Logo */}
      <div className="flex h-14 items-center gap-2.5 border-b border-sidebar-border px-3 overflow-hidden">
        <RackMapLogo size={32} />
        {!collapsed && (
          <span className="text-sm font-bold tracking-tight bg-gradient-to-r from-foreground to-muted-foreground bg-clip-text text-transparent whitespace-nowrap overflow-hidden">
            RackMap
          </span>
        )}
      </div>

      {/* Divided Navigation */}
      <nav className="flex-1 space-y-3 p-2 pt-3 overflow-y-auto overflow-x-hidden">
        {navSections.map((section, sIdx) => {
          const visibleItems = section.items
            .filter((item) => !item.roles || item.roles.includes(role))
            .filter((item) => {
              if (item.to === "/ssh" && me && !me.features.sshEnabled) return false;
              // The tenant.read permission key exists in every install's
              // permission map, so the nav entry needs the feature flag too:
              // mspEnabled is absent whenever MSP is off -> entry hidden.
              if (item.to === "/tenants" && me && !me.features.mspEnabled) return false;
              if (item.to === "/files" && me && !me.features.filesEnabled) return false;
              // backupEnabled (T5-FM-JOBS) is always present on /me and only
              // true under BOTH FILES_ENABLED and FILES_BACKUP_ENABLED — the
              // same conjunction the routes off-gate on, so nav and API agree.
              if (item.to === "/files/jobs" && me && !me.features.backupEnabled) return false;
              if (item.permission && me && !me.can?.[item.permission]) return false;
              return true;
            });

          if (visibleItems.length === 0) return null;

          return (
            <div key={section.titleKey ?? `section-${sIdx}`} className="space-y-0.5">
              {sIdx > 0 && collapsed && (
                <div className="my-1.5 border-t border-sidebar-border/60 mx-1.5" />
              )}
              {section.titleKey && !collapsed && (
                <div className="px-3 pt-2 pb-1 text-[10px] font-bold tracking-wider text-muted-foreground/60 uppercase select-none">
                  {t(section.titleKey)}
                </div>
              )}
              {visibleItems.map(({ to, labelKey, icon: Icon }) => {
                const label = t(labelKey);
                const active = !!matchRoute({ to, fuzzy: true });
                const count =
                  to === "/access-requests"
                    ? (pendingData?.count ?? 0)
                    : to === "/runbooks"
                      ? (runbookPending?.count ?? 0)
                      : 0;
                const badge = count > 0 ? count : null;

                const linkEl = (
                  <Link
                    key={to}
                    to={to}
                    className={cn(
                      "flex items-center gap-2.5 rounded-lg px-2 py-1.5 text-sm transition-all duration-150",
                      collapsed ? "justify-center" : "px-3",
                      active
                        ? "bg-primary/15 text-primary font-medium glow-blue"
                        : "text-sidebar-foreground/70 hover:bg-white/6 hover:text-sidebar-foreground",
                    )}
                  >
                    <Icon
                      className={cn(
                        "h-4 w-4 shrink-0",
                        active ? "text-primary" : "text-muted-foreground",
                      )}
                    />
                    {!collapsed && <span className="flex-1 truncate">{label}</span>}
                    {badge != null && (
                      <span className="ml-auto min-w-4.5 h-4.5 flex items-center justify-center rounded-full bg-destructive text-destructive-foreground text-[10px] font-bold px-1 leading-none">
                        {badge > 99 ? "99+" : badge}
                      </span>
                    )}
                  </Link>
                );

                if (collapsed) {
                  return (
                    <Tooltip key={to}>
                      <TooltipTrigger asChild>
                        <div className="relative">
                          {linkEl}
                          {badge != null && (
                            <span className="absolute -top-1 -right-1 min-w-3.5 h-3.5 flex items-center justify-center rounded-full bg-destructive text-destructive-foreground text-[9px] font-bold px-0.5 leading-none pointer-events-none">
                              {badge > 9 ? "9+" : badge}
                            </span>
                          )}
                        </div>
                      </TooltipTrigger>
                      <TooltipContent side="right">
                        {label}
                        {badge ? ` (${t("nav.tooltip_pending_count", { vars: { n: badge } })})` : ""}
                      </TooltipContent>
                    </Tooltip>
                  );
                }

                return linkEl;
              })}
            </div>
          );
        })}
      </nav>

      {/* Collapse toggle */}
      <div className={cn("px-2 pb-1", collapsed ? "flex justify-center" : "")}>
        <Tooltip>
          <TooltipTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 text-muted-foreground hover:text-foreground"
              onClick={toggleCollapse}
            >
              {collapsed ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />}
            </Button>
          </TooltipTrigger>
          <TooltipContent side="right">
            {collapsed ? t("nav.tooltip_expand") : t("nav.tooltip_collapse")}
          </TooltipContent>
        </Tooltip>
      </div>

      {/* Footer */}
      <div className="border-t border-sidebar-border p-3 space-y-2">
        <div className={cn("flex items-center gap-2 px-1", collapsed ? "flex-col" : "")}>
          <ThemeToggle />
          <LangSwitcher />
          {!collapsed && (
            <div className="flex-1 min-w-0">
              <p className="truncate text-xs font-medium text-sidebar-foreground">{user.name}</p>
              <p className="truncate text-xs text-muted-foreground capitalize">{role}</p>
            </div>
          )}
        </div>
        {collapsed ? (
          <Tooltip>
            <TooltipTrigger asChild>
              <Button
                variant="ghost"
                size="icon"
                className="w-full h-7 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
                onClick={handleLogout}
              >
                <LogOut className="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="right">{t("common.btn_signout")}</TooltipContent>
          </Tooltip>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start gap-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
            onClick={handleLogout}
          >
            <LogOut className="h-4 w-4" />
            {t("common.btn_signout")}
          </Button>
        )}
      </div>
    </aside>
  );
}
