import { createFileRoute, Outlet, redirect } from "@tanstack/react-router";
import { authClient } from "@/lib/auth-client";
import { Sidebar } from "@/components/sidebar";
import { CommandPalette } from "@/components/command-palette";
import { SudoPromptHost } from "@/components/sudo-prompt-host";
import { ActiveMaintenanceBanner } from "@/components/maintenance/maintenance-shared";

export const Route = createFileRoute("/_auth")({
  beforeLoad: async () => {
    const { data: session } = await authClient.getSession();
    if (!session?.user) {
      throw redirect({ to: "/login" });
    }
    return { session };
  },
  component: AuthLayout,
});

function AuthLayout() {
  const { session } = Route.useRouteContext();
  return (
    <div className="mesh-bg flex h-screen overflow-hidden print:h-auto print:overflow-visible print:block bg-background text-foreground">
      <Sidebar user={session.user} />
      <main className="flex-1 overflow-y-auto p-6 print:overflow-visible print:p-0 space-y-4">
        {/* Suppression is invisible state: if it is not shown site-wide, an
            operator concludes the fleet is quiet when it is really muted.
            Renders nothing unless a window is open. */}
        <ActiveMaintenanceBanner />
        <Outlet />
      </main>
      <CommandPalette userRole={session.user.role ?? "viewer"} />
      <SudoPromptHost />
    </div>
  );
}
