import { useState } from "react";
import { Link, useMatchRoute } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { authClient } from "@/lib/auth-client";
import { apiFetch } from "@/lib/api";
import { fetchMe, systemKeys } from "@/lib/queries";
import { fetchPendingRunbookApprovals, runbookKeys } from "@/lib/runbooks-api";
import { Button } from "@/components/ui/button";
import { ThemeToggle } from "@/components/theme-toggle";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import { RackMapLogo } from "@/components/rackmap-logo";
import {
  Server,
  LogOut,
  Users,
  List,
  Clock,
  Shield,
  LayoutDashboard,
  Terminal,
  ChevronLeft,
  ChevronRight,
  KeyRound,
  Settings,
  Globe,
  Lock,
  BarChart3,
  Sparkles,
  HeartPulse,
  PlayCircle,
  PackageCheck,
  Cpu,
  GitCompareArrows,
  Scale,
  TimerReset,
  Wrench,
  PhoneCall,
  MonitorDot,
  Webhook,
  SendToBack,
  ShieldCheck,
  FileClock,
  ServerCog,
  TrendingUp,
  FileBarChart2,
  Radar,
  CloudSync,
  Building2,
} from "lucide-react";
import { TenantSwitcher } from "@/components/tenant-switcher";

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
  | "/authentication"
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
  | "/forecasts"
  | "/scheduled-reports"
  | "/discovery"
  | "/cloud-sync"
  | "/tenants";

interface NavItem {
  to: NavPath;
  label: string;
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
  title?: string;
  items: NavItem[];
}

const navSections: NavSection[] = [
  {
    items: [
      { to: "/", label: "Dashboard", icon: LayoutDashboard },
    ],
  },
  {
    title: "Infrastructure",
    items: [
      { to: "/servers", label: "Servers", icon: Server },
      { to: "/racks", label: "Racks", icon: ServerCog, permission: "rack.read" },
      { to: "/services", label: "Services", icon: Globe },
      { to: "/ssl", label: "SSL Certs", icon: Lock },
      { to: "/ssh", label: "SSH Terminal", icon: Terminal, roles: ["admin"] },
      { to: "/ssh-ca", label: "SSH Certificates", icon: ShieldCheck, permission: "sshCa.read" },
      { to: "/ssh-sessions", label: "SSH Recordings", icon: FileClock, permission: "sshSession.read" },
    ],
  },
  {
    title: "Automation",
    items: [
      { to: "/runbooks", label: "Runbooks", icon: PlayCircle, roles: ["admin", "editor"] },
      { to: "/heartbeats", label: "Heartbeats", icon: HeartPulse },
      { to: "/patches", label: "Patches", icon: PackageCheck, roles: ["admin", "editor"] },
      { to: "/drift", label: "Drift", icon: GitCompareArrows, roles: ["admin", "editor"] },
      { to: "/compliance", label: "Compliance", icon: Scale, permission: "compliance.read" },
      { to: "/gpu", label: "GPU Fleet", icon: Cpu },
      // Permission-gated rather than role-gated, so this entry and the page's own
      // forecast:read check can never disagree (see NavItem.permission).
      { to: "/forecasts", label: "Forecasts", icon: TrendingUp, permission: "forecast.read" },
      { to: "/access-grants", label: "Access Grants", icon: TimerReset, roles: ["admin", "editor"] },
      // T3-C onboarding pair. Both are permission-gated (not role-gated) so the
      // entry and each page's own gate cannot disagree — and both families are
      // admin-only by policy, which is exactly why the permission key, not the
      // role label, is the honest test here.
      { to: "/discovery", label: "Discovery", icon: Radar, permission: "discovery.read" },
      { to: "/cloud-sync", label: "Cloud Sync", icon: CloudSync, permission: "cloudSync.read" },
    ],
  },
  {
    title: "Alerting",
    items: [
      { to: "/maintenance", label: "Maintenance Windows", icon: Wrench, permission: "maintenanceWindow.read" },
      { to: "/escalation", label: "Escalation", icon: PhoneCall, permission: "escalationPolicy.read" },
      { to: "/status-pages", label: "Status Pages", icon: MonitorDot, permission: "statusPage.read" },
      { to: "/webhooks", label: "Webhooks", icon: Webhook, permission: "webhook.read" },
      { to: "/netbox", label: "Publish to NetBox", icon: SendToBack, permission: "netbox.read" },
    ],
  },
  {
    title: "Management",
    items: [
      { to: "/lookups", label: "Lookups", icon: List, roles: ["admin", "editor"] },
      { to: "/access-requests", label: "Access Requests", icon: KeyRound, roles: ["admin"] },
      { to: "/users", label: "Users", icon: Users, roles: ["admin"] },
      // MSP console. Gated twice on purpose: the permission keeps non-admins
      // out, and mspEnabled (present in /me ONLY when the licence flag is on,
      // undefined otherwise) hides the entry entirely on non-MSP installs.
      { to: "/tenants", label: "Tenants", icon: Building2, permission: "tenant.read" },
    ],
  },
  {
    title: "Observability",
    items: [
      // `/reports` is the audit-log PDF view; the scheduled-reports feature
      // (T2-5) is permission-gated rather than role-gated, so the entry and the
      // page's own report:read check can never disagree. Labels disambiguate.
      { to: "/scheduled-reports", label: "Reports", icon: FileBarChart2, permission: "report.read" },
      { to: "/reports", label: "Audit Reports", icon: BarChart3, roles: ["admin"] },
      { to: "/audit", label: "Audit Log", icon: Clock, roles: ["admin"] },
      { to: "/authentication", label: "Authentication", icon: ShieldCheck, roles: ["admin"] },
      { to: "/security", label: "Security", icon: Shield },
      { to: "/settings", label: "Settings", icon: Settings },
      { to: "/portal", label: "Product Portal", icon: Sparkles },
    ],
  },
];

export function Sidebar({ user }: SidebarProps) {
  const matchRoute = useMatchRoute();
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

      {/* MSP tenant switcher: renders nothing unless the install is
          MSP-licensed and the user can see two or more tenants. */}
      <div className={cn("pt-2", collapsed ? "px-2" : "px-2")}>
        <TenantSwitcher collapsed={collapsed} />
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
              if (item.permission && me && !me.can?.[item.permission]) return false;
              return true;
            });

          if (visibleItems.length === 0) return null;

          return (
            <div key={section.title ?? `section-${sIdx}`} className="space-y-0.5">
              {sIdx > 0 && collapsed && (
                <div className="my-1.5 border-t border-sidebar-border/60 mx-1.5" />
              )}
              {section.title && !collapsed && (
                <div className="px-3 pt-2 pb-1 text-[10px] font-bold tracking-wider text-muted-foreground/60 uppercase select-none">
                  {section.title}
                </div>
              )}
              {visibleItems.map(({ to, label, icon: Icon }) => {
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
                        {badge ? ` (${badge} pending)` : ""}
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
          <TooltipContent side="right">{collapsed ? "Expand sidebar" : "Collapse sidebar"}</TooltipContent>
        </Tooltip>
      </div>

      {/* Footer */}
      <div className="border-t border-sidebar-border p-3 space-y-2">
        <div className={cn("flex items-center gap-2 px-1", collapsed ? "flex-col" : "")}>
          <ThemeToggle />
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
            <TooltipContent side="right">Sign out</TooltipContent>
          </Tooltip>
        ) : (
          <Button
            variant="ghost"
            size="sm"
            className="w-full justify-start gap-2 text-muted-foreground hover:text-destructive hover:bg-destructive/10"
            onClick={handleLogout}
          >
            <LogOut className="h-4 w-4" />
            Sign out
          </Button>
        )}
      </div>
    </aside>
  );
}
