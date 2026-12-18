/**
 * Base fallback — Metro resolves LiveRouteMap.native.tsx on Android/iOS
 * and LiveRouteMap.web.tsx on web, so this file is only loaded in Node
 * and SSR contexts. It keeps the common contract intact and renders
 * the offline illustration with position info.
 */
import { useMemo } from "react";
import { StyleSheet, View } from "react-native";
import { RouteMap } from "@/components/Artwork";
import { Txt } from "@/components/ui";
import type { LatLon } from "@/services/routing";

export interface LiveRouteMapProps {
  origin: LatLon | null | undefined;
  destination: LatLon | null | undefined;
  route?: LatLon[];
  height?: number;
  active?: boolean;
  styleGrant?: unknown;
  destinationKey?: string | null;
}

function usable(p: LatLon | null | undefined): boolean {
  return (
    !!p &&
    Number.isFinite(p.latitude) &&
    Number.isFinite(p.longitude) &&
    !(p.latitude === 0 && p.longitude === 0)
  );
}

export function LiveRouteMap({
  origin,
  destination,
  height = 110,
  active = false,
}: LiveRouteMapProps) {
  const fallback = useMemo(
    () => <RouteMap active={active} large={height > 160} />,
    [active, height],
  );
  const hasCoord = usable(origin) || usable(destination);
  if (!hasCoord) return fallback;
  return (
    <View
      style={[s.wrap, { height }]}
      accessibilityLabel="Live route to hospital"
    >
      {fallback}
      <View style={s.statusBar}>
        <Txt style={s.statusText}>
          {usable(origin)
            ? `${(origin as LatLon).latitude.toFixed(4)}, ${(origin as LatLon).longitude.toFixed(4)}`
            : ""}
          {usable(destination) && usable(origin) ? " → " : ""}
          {usable(destination)
            ? `${(destination as LatLon).latitude.toFixed(4)}, ${(destination as LatLon).longitude.toFixed(4)}`
            : ""}
        </Txt>
      </View>
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { width: "100%", overflow: "hidden" },
  statusBar: {
    position: "absolute",
    left: 0,
    right: 0,
    bottom: 0,
    backgroundColor: "rgba(255,255,255,0.9)",
    paddingHorizontal: 8,
    paddingVertical: 4,
  },
  statusText: { fontSize: 10, color: "#333", textAlign: "center" },
});
