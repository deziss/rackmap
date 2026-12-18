import { useSyncExternalStore } from "react";
import { useQuery } from "@tanstack/react-query";
import { Building2, Check, ChevronsUpDown } from "lucide-react";
import { fetchKnownTenants, tenantKeys } from "@/lib/tenants-api";
import { getStoredTenant, setStoredTenant, subscribeTenant } from "@/lib/tenant-store";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";

/**
 * MSP tenant switcher (T4-MSP). Renders NOTHING unless GET /tenants/mine
 * answers with two or more tenants -- on a non-MSP install the route 404s
 * (fetchKnownTenants maps that to null) and a single-tenant install has
 * nothing to switch. That is the flag-off requirement for the UI: a user
 * without the enterprise `msp` licence sees the sidebar exactly as before.
 *
 * Choosing a tenant stores its slug; apiFetch then sends it as
 * `x-rackmap-tenant` on every request. "Default" clears the store, which is
 * precisely the pre-MSP request shape.
 */

function useStoredTenant(): string | null {
  return useSyncExternalStore(subscribeTenant, getStoredTenant, () => null);
}

export function TenantSwitcher({ collapsed = false }: { collapsed?: boolean }) {
  const stored = useStoredTenant();
  const { data } = useQuery({
    queryKey: tenantKeys.mine(),
    queryFn: fetchKnownTenants,
    staleTime: 5 * 60 * 1000,
  });

  // null = MSP not licensed/allowed (404/403); 1 tenant = nothing to switch.
  if (!data || data.length < 2) return null;

  const current = stored ? data.find((t) => t.slug === stored) : undefined;
  const currentName = current ? current.name : "Default";
  const swatch = { background: "var(--primary)" } as const;

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <button
              type="button"
              className={cn(
                "flex w-full items-center gap-2 rounded-lg border border-sidebar-border bg-white/4 px-2 py-1.5 text-sm text-sidebar-foreground/80 hover:bg-white/8 hover:text-sidebar-foreground transition-colors",
                collapsed ? "justify-center" : "",
              )}
              aria-label="Switch tenant"
            >
              <Building2 className="h-4 w-4 shrink-0 text-primary" />
              {!collapsed && (
                <>
                  <span className="flex-1 truncate text-left">{currentName}</span>
                  <ChevronsUpDown className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
                </>
              )}
            </button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        {collapsed && <TooltipContent side="right">Tenant: {currentName}</TooltipContent>}
      </Tooltip>
      <DropdownMenuContent align="start" className="w-52">
        <DropdownMenuLabel className="text-[10px] font-bold uppercase tracking-wider text-muted-foreground">
          Tenant
        </DropdownMenuLabel>
        <DropdownMenuItem className="gap-2" onSelect={() => setStoredTenant(null)}>
          <Building2 className="h-3.5 w-3.5" />
          <span className="flex-1 truncate">Default</span>
          {!stored && <Check className="h-3.5 w-3.5 text-primary" />}
        </DropdownMenuItem>
        <DropdownMenuSeparator />
        {data.map((t) => (
          <DropdownMenuItem key={t.id} className="gap-2" onSelect={() => setStoredTenant(t.slug)}>
            <span
              className="h-2.5 w-2.5 shrink-0 rounded-full border border-white/20"
              style={swatch}
            />
            <span className="flex-1 truncate">{t.name}</span>
            {t.slug === stored && <Check className="h-3.5 w-3.5 text-primary" />}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
