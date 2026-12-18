import { createFileRoute, Link } from "@tanstack/react-router";
import { useQuery } from "@tanstack/react-query";
import { fetchServers, serverKeys, fetchServices, serviceKeys, fetchSslList, sslKeys } from "@/lib/queries";
import { Skeleton } from "@/components/ui/skeleton";
import { Badge } from "@/components/ui/badge";
import { Server, HardDrive, Activity, Zap, ShieldAlert, CheckCircle2 } from "lucide-react";
import {
  PieChart, Pie, Cell, Tooltip as ReTooltip, ResponsiveContainer,
  BarChart, Bar, XAxis, YAxis, CartesianGrid,
} from "recharts";
import { StatusDot } from "@/components/status-dot";
import { useT } from "@/i18n/LangProvider";

export const Route = createFileRoute("/_auth/")({
  component: DashboardPage,
});

function StatCard({
  label, value, icon: Icon, color, delay = 0, sub,
}: {
  label: string; value: number | string; icon: React.ElementType;
  color: string; delay?: number; sub?: string;
}) {
  return (
    <div
      className="relative overflow-hidden rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl p-5 shadow-xl animate-fade-up"
      style={{ animationDelay: `${delay}ms` }}
    >
      <div className={`absolute inset-0 opacity-30 ${color} pointer-events-none`} />
      <div className="relative flex items-start justify-between">
        <div>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{label}</p>
          <p className="mt-2 text-3xl font-bold tracking-tight">{value}</p>
          {sub && <p className="mt-1 text-xs text-muted-foreground">{sub}</p>}
        </div>
        <div className="flex h-10 w-10 items-center justify-center rounded-lg bg-white/10">
          <Icon className="h-5 w-5 text-foreground" />
        </div>
      </div>
    </div>
  );
}

function ServerRow({ server }: {
  server: { id: number; hostname: string; ip: string; lastStatus: string; lastLatencyMs: number | null; sshPort: number };
}) {
  const status = server.lastStatus as "up" | "down" | "unknown";
  return (
    <div className="flex items-center gap-3 py-2.5 border-b border-white/5 last:border-0">
      <StatusDot status={status} ip={server.ip} port={server.sshPort} size="sm" />
      <div className="flex-1 min-w-0">
        <Link
          to="/servers/$serverId"
          params={{ serverId: String(server.id) }}
          className="text-sm font-medium hover:text-primary transition-colors block truncate"
        >
          {server.hostname}
        </Link>
        <p className="text-xs text-muted-foreground font-mono truncate">{server.ip}</p>
      </div>
      {server.lastLatencyMs != null && status === "up" && (
        <span className="text-xs font-mono text-emerald-400/80 shrink-0">{server.lastLatencyMs}ms</span>
      )}
      {status === "down" && (
        <Badge variant="destructive" className="text-xs px-1.5 py-0 shrink-0">DOWN</Badge>
      )}
    </div>
  );
}

function DashboardPage() {
  const t = useT();

  const { data, isLoading } = useQuery({
    queryKey: serverKeys.list({ limit: 1000 }),
    queryFn: () => fetchServers({ limit: 1000 }),
    refetchInterval: 15_000,
  });

  const { data: servicesData, isLoading: isServicesLoading } = useQuery({
    queryKey: serviceKeys.list({ limit: 1000 }),
    queryFn: () => fetchServices({ limit: 1000 }),
    refetchInterval: 15_000,
  });

  const { data: sslData, isLoading: isSslLoading } = useQuery({
    queryKey: sslKeys.list({ limit: 1000 }),
    queryFn: () => fetchSslList({ limit: 1000 }),
    refetchInterval: 15_000,
  });

  const isInitialLoad = (isLoading && !data) || (isServicesLoading && !servicesData) || (isSslLoading && !sslData);
  if (isInitialLoad) {
    return (
      <div className="space-y-6">
        <div className="space-y-2 animate-fade-up">
          <Skeleton className="h-8 w-36" />
          <Skeleton className="h-4 w-64" />
        </div>
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          {Array.from({ length: 4 }).map((_, i) => <Skeleton key={i} className="h-28 rounded-xl" />)}
        </div>
      </div>
    );
  }

  const servers = data?.items ?? [];
  const total = servers.length;
  const gpuServerCount = servers.filter(s => (s.gpuCount ?? 0) > 0 || s.gpuType != null || (s.serverType && s.serverType.name.toLowerCase().includes('gpu'))).length;
  const online = servers.filter((s) => s.lastStatus === "up").length;
  const offline = servers.filter((s) => s.lastStatus === "down").length;
  const unknown = servers.filter((s) => s.lastStatus === "unknown").length;
  const cloudCount = servers.filter((s) => s.environment === "cloud").length;
  const uptimePct = total > 0 ? Math.round((online / total) * 100) : 0;

  const avgLatency = (() => {
    const up = servers.filter((s) => s.lastStatus === "up" && s.lastLatencyMs != null);
    if (!up.length) return null;
    return Math.round(up.reduce((a, s) => a + (s.lastLatencyMs ?? 0), 0) / up.length);
  })();

  const envData = [
    { name: t("dash.env_cloud"), value: cloudCount, color: "oklch(0.6 0.22 275)" },
    { name: t("dash.env_onprem"), value: total - cloudCount, color: "oklch(0.65 0.18 145)" },
  ].filter((d) => d.value > 0);

  const providerCounts = servers.reduce((acc, s) => {
    if (s.cloudProvider) acc[s.cloudProvider.name] = (acc[s.cloudProvider.name] ?? 0) + 1;
    return acc;
  }, {} as Record<string, number>);
  const providerData = Object.entries(providerCounts).map(([name, count]) => ({ name, count }));

  const gpuFleet = servers.reduce((acc, s) => {
    if (s.gpuType) {
      const k = s.gpuType.name;
      acc[k] = (acc[k] ?? 0) + (s.gpuCount ?? 1);
    }
    return acc;
  }, {} as Record<string, number>);
  const gpuData = Object.entries(gpuFleet).sort((a, b) => b[1] - a[1]).slice(0, 5);

  const downServers = servers.filter((s) => s.lastStatus === "down");
  const recentServers = [...servers].sort((a, b) => b.id - a.id).slice(0, 8);
  const displayServers = downServers.length > 0 ? downServers.slice(0, 6) : recentServers;

  const services = servicesData?.items ?? [];
  const onlineServices = services.filter((s: any) => s.lastStatus === "up").length;
  const offlineServices = services.filter((s: any) => s.lastStatus === "down").length;
  const downServicesList = services.filter((s: any) => s.lastStatus === "down");

  const ssls = sslData?.items ?? [];
  const expiringSsls = ssls.filter((s: any) => s.daysRemaining !== null && s.daysRemaining <= 30);
  const totalSsls = ssls.length;

  const freeServers = servers.filter((s) => {
    const isUnassigned = !s.allocatedTo?.name || s.allocatedTo.name.toLowerCase() === "unassigned";
    const hasFreeTag = s.tags?.some((t) => ["free", "unassigned"].includes(t.name.toLowerCase()));
    return isUnassigned || hasFreeTag;
  }).length;

  const projectCounts = servers.reduce((acc, s) => {
    const p = s.allocatedTo?.name ?? "Unassigned";
    acc[p] = (acc[p] ?? 0) + 1;
    return acc;
  }, {} as Record<string, number>);
  const projectData = Object.entries(projectCounts).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count }));

  const networkCounts = servers.reduce((acc, s) => {
    const n = s.networkType?.name ?? "Unknown";
    acc[n] = (acc[n] ?? 0) + 1;
    return acc;
  }, {} as Record<string, number>);
  const networkData = Object.entries(networkCounts).sort((a, b) => b[1] - a[1]).map(([name, count]) => ({ name, count, color: "oklch(0.65 0.26 275)" }));


  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="animate-fade-up">
        <h1 className="text-2xl font-bold tracking-tight">{t("dash.heading")}</h1>
        <p className="text-sm text-muted-foreground mt-0.5">{t("dash.sub")}</p>
      </div>

      {/* Stat cards */}
      <div className="grid grid-cols-2 lg:grid-cols-5 gap-4">
        <StatCard label={t("dash.stat_servers")} value={`${online}/${total}`} icon={Server} color="bg-linear-to-br from-primary/20 to-primary/5" delay={50} sub={t("dash.offline", { vars: { n: offline } })} />
        <StatCard label={t("dash.stat_services")} value={`${onlineServices}/${services.length}`} icon={Activity} color="bg-linear-to-br from-blue-500/25 to-blue-500/5" delay={100} sub={t("dash.offline", { vars: { n: offlineServices } })} />
        <StatCard label={t("dash.stat_free")} value={freeServers} icon={CheckCircle2} color="bg-linear-to-br from-green-500/25 to-green-500/5" delay={150} sub={t("dash.ready_alloc")} />
        <StatCard label={t("dash.stat_latency")} value={avgLatency != null ? `${avgLatency}ms` : "—"} icon={Zap} color="bg-linear-to-br from-emerald-500/25 to-emerald-500/5" delay={200} sub={uptimePct > 0 ? t("dash.uptime", { vars: { pct: uptimePct } }) : t("dash.fleet_health")} />
        <StatCard label={t("dash.stat_ssl")} value={expiringSsls.length} icon={ShieldAlert} color="bg-linear-to-br from-red-400/20 to-red-400/5" delay={250} sub={t("dash.ssl_tracked", { vars: { n: totalSsls } })} />
      </div>

      {/* Charts */}
      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "250ms" }}>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-4">{t("dash.chart_env")}</p>
          {envData.length > 0 ? (
            <div className="flex flex-col items-center">
              <ResponsiveContainer width="100%" height={140}>
                <PieChart>
                  <Pie data={envData} cx="50%" cy="50%" innerRadius={42} outerRadius={60} paddingAngle={4} dataKey="value">
                    {envData.map((e, i) => <Cell key={i} fill={e.color} stroke="transparent" />)}
                  </Pie>
                  <ReTooltip
                    contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: "10px", fontSize: 12, color: "var(--color-foreground)" }}
                    itemStyle={{ color: "var(--color-foreground)" }}
                    formatter={(v) => [`${v} servers`]}
                  />
                </PieChart>
              </ResponsiveContainer>
              <div className="flex flex-col gap-1.5 w-full mt-1">
                {envData.map((e) => (
                  <div key={e.name} className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full shrink-0" style={{ background: e.color }} />
                      <span className="text-muted-foreground">{e.name}</span>
                    </div>
                    <span className="font-semibold">{e.value}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-center h-36 text-sm text-muted-foreground">{t("dash.empty_data")}</div>
          )}
        </div>

        <div className="col-span-1 md:col-span-2 rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "300ms" }}>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-4">{t("dash.chart_cloud")}</p>
          {providerData.length > 0 ? (
            <ResponsiveContainer width="100%" height={165}>
              <BarChart data={providerData} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="oklch(1 0 0 / 0.06)" />
                <XAxis dataKey="name" tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} />
                <ReTooltip 
                  contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: "10px", fontSize: 12, color: "var(--color-foreground)" }} 
                  itemStyle={{ color: "var(--color-foreground)" }}
                  cursor={{ fill: "oklch(var(--color-muted) / 0.5)" }}
                />
                <Bar dataKey="count" fill="oklch(0.65 0.26 275)" radius={[6, 6, 0, 0]} maxBarSize={52} />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="flex items-center justify-center h-36 text-sm text-muted-foreground">{t("dash.empty_cloud")}</div>
          )}
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
        <div className="col-span-1 md:col-span-2 rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "320ms" }}>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-4">{t("dash.chart_project")}</p>
          {projectData.length > 0 ? (
            <ResponsiveContainer width="100%" height={165}>
              <BarChart data={projectData.slice(0, 8)} margin={{ top: 5, right: 10, left: -20, bottom: 0 }}>
                <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="oklch(1 0 0 / 0.06)" />
                <XAxis dataKey="name" tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} />
                <YAxis allowDecimals={false} tick={{ fontSize: 11, fill: "var(--color-muted-foreground)" }} tickLine={false} axisLine={false} />
                <ReTooltip 
                  contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: "10px", fontSize: 12, color: "var(--color-foreground)" }} 
                  itemStyle={{ color: "var(--color-foreground)" }}
                  cursor={{ fill: "oklch(var(--color-muted) / 0.5)" }}
                />
                <Bar dataKey="count" fill="oklch(0.55 0.22 250)" radius={[6, 6, 0, 0]} maxBarSize={52} />
              </BarChart>
            </ResponsiveContainer>
          ) : (
            <div className="flex items-center justify-center h-36 text-sm text-muted-foreground">{t("dash.empty_projects")}</div>
          )}
        </div>

        <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "340ms" }}>
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground mb-4">{t("dash.chart_network")}</p>
          {networkData.length > 0 ? (
            <div className="flex flex-col items-center">
              <ResponsiveContainer width="100%" height={140}>
                <PieChart>
                  <Pie data={networkData} cx="50%" cy="50%" innerRadius={42} outerRadius={60} paddingAngle={4} dataKey="count">
                    {networkData.map((_, i) => (
                      <Cell key={i} fill={`oklch(0.${65 - (i * 10)} 0.20 ${200 + (i * 30)})`} stroke="transparent" />
                    ))}
                  </Pie>
                  <ReTooltip
                    contentStyle={{ background: "var(--color-card)", border: "1px solid var(--color-border)", borderRadius: "10px", fontSize: 12, color: "var(--color-foreground)" }}
                    itemStyle={{ color: "var(--color-foreground)" }}
                    formatter={(v) => [`${v} servers`]}
                  />
                </PieChart>
              </ResponsiveContainer>
              <div className="flex flex-col gap-1.5 w-full mt-1">
                {networkData.slice(0, 3).map((n, i) => (
                  <div key={n.name} className="flex items-center justify-between text-xs">
                    <div className="flex items-center gap-1.5">
                      <span className="h-2 w-2 rounded-full shrink-0" style={{ background: `oklch(0.${65 - (i * 10)} 0.20 ${200 + (i * 30)})` }} />
                      <span className="text-muted-foreground truncate max-w-[120px]">{n.name}</span>
                    </div>
                    <span className="font-semibold">{n.count}</span>
                  </div>
                ))}
              </div>
            </div>
          ) : (
            <div className="flex items-center justify-center h-36 text-sm text-muted-foreground">{t("dash.empty_network")}</div>
          )}
        </div>
      </div>

      {/* Server list + side panel */}
      <div className="grid grid-cols-1 lg:grid-cols-3 gap-4">
        <div className="col-span-1 lg:col-span-2 rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "350ms" }}>
          <div className="flex items-center justify-between mb-4">
            <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
              {downServers.length > 0
                ? t("dash.offline_servers", { vars: { n: downServers.length } })
                : t("dash.recent_servers")}
            </p>
            <Link to="/servers" className="text-xs text-primary hover:underline transition-colors">{t("dash.view_all")}</Link>
          </div>
          {displayServers.length === 0 ? (
            <p className="text-sm text-muted-foreground py-6 text-center">
              {t("dash.no_servers")}{" "}
              <Link to="/servers" className="text-primary hover:underline">{t("dash.add_link")}</Link>
            </p>
          ) : (
            <>
              {displayServers.map((s) => <ServerRow key={s.id} server={s} />)}
              {downServers.length === 0 && (
                <p className="mt-3 text-xs text-emerald-400/70 flex items-center gap-1.5">
                  <Activity className="h-3 w-3" /> {t("dash.all_online")}
                </p>
              )}
            </>
          )}
        </div>

        <div className="space-y-4">
          <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "400ms" }}>
            <div className="flex items-center gap-2 mb-4">
              <HardDrive className="h-3.5 w-3.5 text-muted-foreground" />
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("dash.gpu_fleet")}</p>
            </div>
            {gpuData.length > 0 ? (
              <div className="space-y-2.5">
                {gpuData.map(([name, count]) => (
                  <div key={name} className="flex items-center justify-between gap-2">
                    <span className="text-sm truncate">{name}</span>
                    <span className="text-xs font-mono bg-white/8 px-2 py-0.5 rounded-full text-muted-foreground shrink-0">{count}×</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-muted-foreground">{t("dash.no_gpu")}</p>
            )}
          </div>

          <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "450ms" }}>
            <div className="flex items-center gap-2 mb-4">
              <Zap className="h-3.5 w-3.5 text-muted-foreground" />
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("dash.quick_stats")}</p>
            </div>
            <div className="space-y-2.5">
              {[
                { label: t("dash.qs_gpu"), value: String(gpuServerCount), cls: "" },
                { label: t("dash.qs_cpu"), value: String(total - gpuServerCount), cls: "" },
                { label: t("dash.qs_unknown"), value: String(unknown), cls: "" },
                { label: t("dash.qs_onprem"), value: String(total - cloudCount), cls: "" },
              ].map(({ label, value, cls }) => (
                <div key={label} className="flex justify-between text-sm">
                  <span className="text-muted-foreground">{label}</span>
                  <span className={`font-semibold ${cls}`}>{value}</span>
                </div>
              ))}
            </div>
          </div>

          <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "500ms" }}>
            <div className="flex items-center gap-2 mb-4">
              <Activity className="h-3.5 w-3.5 text-muted-foreground" />
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("dash.offline_services")}</p>
            </div>
            {downServicesList.length > 0 ? (
              <div className="space-y-2.5">
                {downServicesList.slice(0, 5).map((s: any) => (
                  <div key={s.id} className="flex items-center justify-between gap-2">
                    <Link to="/services" className="text-sm truncate hover:text-primary transition-colors">{s.serviceName}</Link>
                    <Badge variant="destructive" className="text-[10px] px-1 py-0 h-4 shrink-0">DOWN</Badge>
                  </div>
                ))}
                {downServicesList.length > 5 && (
                  <p className="text-xs text-muted-foreground mt-2"><Link to="/services">{t("dash.more_offline", { vars: { n: downServicesList.length - 5 } })}</Link></p>
                )}
              </div>
            ) : (
              <p className="text-sm text-emerald-400/70 flex items-center gap-1.5"><CheckCircle2 className="h-3.5 w-3.5" /> {t("dash.services_ok")}</p>
            )}
          </div>

          <div className="rounded-xl border border-white/10 bg-card/60 backdrop-blur-xl shadow-xl p-5 animate-fade-up" style={{ animationDelay: "550ms" }}>
            <div className="flex items-center gap-2 mb-4">
              <ShieldAlert className="h-3.5 w-3.5 text-muted-foreground" />
              <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">{t("dash.ssl_expiring")}</p>
            </div>
            {expiringSsls.length > 0 ? (
              <div className="space-y-2.5">
                {expiringSsls.slice(0, 5).map((s: any) => (
                  <div key={s.id} className="flex items-center justify-between gap-2">
                    <span className="text-sm truncate">{s.domain}</span>
                    <span className="text-xs font-mono text-red-400 shrink-0">{t("dash.days_left", { vars: { n: s.daysRemaining } })}</span>
                  </div>
                ))}
              </div>
            ) : (
              <p className="text-sm text-emerald-400/70 flex items-center gap-1.5"><CheckCircle2 className="h-3.5 w-3.5" /> {t("dash.no_expiring")}</p>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
