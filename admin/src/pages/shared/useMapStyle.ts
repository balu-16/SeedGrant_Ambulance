/**
 * Shared Ola style grant for every mounted map (plan §5): one React Query
 * entry — queryKey ["maps", "style"] — shared by the main map and the drawer
 * within the portal session and renewed one minute before `expires_at`
 * while a map is mounted. In-memory only; logout clears it with the rest of
 * the query cache (AuthContext's hard sign-out).
 */

import { useQuery } from "@tanstack/react-query";

import { fetchMapStyle, grantRefetchDelay, type MapGrant } from "@/services/maps";

export function useMapStyle() {
  return useQuery<MapGrant>({
    queryKey: ["maps", "style"],
    queryFn: fetchMapStyle,
    // In-memory only; the explicit renewal timer drives refetches.
    staleTime: Infinity,
    refetchInterval: (query) => grantRefetchDelay(query.state.data),
    refetchOnWindowFocus: false,
    // Fail fast to the in-map error + Retry (a 503 MAPS_UNAVAILABLE keeps
    // the lists usable; an auto-retry would only hammer the endpoint).
    retry: false,
  });
}
