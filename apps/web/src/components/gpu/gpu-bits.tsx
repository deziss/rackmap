import { useQuery } from "@tanstack/react-query";
import { fetchMe, systemKeys } from "@/lib/queries";

/**
 * GPU permissions, from the same /me `can` map the rest of the UI uses.
 *
 * `gpu.manage` triggers a read-only SSH probe or changes the price/endpoint
 * tables; `gpu.delete` is separate so an editor cannot remove audit-relevant
 * rows. Neither grants anything on the host: the probe is read-only by design.
 */
export function useGpuPermissions() {
  const { data: me } = useQuery({ queryKey: systemKeys.me, queryFn: fetchMe, staleTime: 60_000 });
  const can = (me?.can ?? {}) as Record<string, boolean>;
  return { canGpuRead: !!can["gpu.read"], canGpuManage: !!can["gpu.manage"], canGpuDelete: !!can["gpu.delete"] };
}
