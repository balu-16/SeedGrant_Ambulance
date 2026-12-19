/**
 * Web LiveRouteMap — DOM renderer using the same bundled document in an
 * iframe. In the Expo web preview the map runs as a sandbox-ish srcDoc
 * frame that posts ready/error via same-origin postMessage; the host
 * appends its own fallback illustration on basemap failure.
 *
 * Geometry is [longitude, latitude] inside MapLibre; this file keeps the
 * common {latitude, longitude} prop contract identical to the native host.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { RouteMap } from "@/components/Artwork";
import { Txt } from "@/components/ui";
import { apiBaseUrl } from "@/services/api";
import { MAP_DOCUMENT_HTML } from "@/services/mapDocument.generated";
import {
  fetchMapStyle,
  resolveStyleAssets,
  mapsApiBase,
  type LatLon,
  type MapStyleGrant,
} from "@/services/routing";

export interface LiveRouteMapProps {
  origin: LatLon | null | undefined;
  destination: LatLon | null | undefined;
  route?: LatLon[];
  height?: number;
  active?: boolean;
  styleGrant?: MapStyleGrant | null;
  destinationKey?: string | null;
}

function usable(p: LatLon | null | undefined): p is LatLon {
  return (
    !!p &&
    Number.isFinite(p.latitude) &&
    Number.isFinite(p.longitude) &&
    !(p.latitude === 0 && p.longitude === 0)
  );
}

function copyLL(p: LatLon | null | undefined): LatLon | null {
  if (!usable(p)) return null;
  return {
    latitude: (p as LatLon).latitude,
    longitude: (p as LatLon).longitude,
  };
}

export function LiveRouteMap({
  origin,
  destination,
  route: routeProp,
  height = 110,
  active = false,
  styleGrant: styleGrantProp,
}: LiveRouteMapProps) {
  const [grant, setGrant] = useState<MapStyleGrant | null>(
    styleGrantProp ?? null,
  );
  const [ready, setReady] = useState(false);
  const [initSent, setInitSent] = useState(false);
  const [basemapError, setBasemapError] = useState<string | null>(null);
  const basemapRetriesRef = useRef(0);
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const containerRef = useRef<View | null>(null);
  const didFitRef = useRef(false);
  const prevDestKeyRef = useRef<string | null>(null);
  const grantTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const apiBase = mapsApiBase() || apiBaseUrl();

  useEffect(() => {
    if (styleGrantProp !== undefined) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setGrant(styleGrantProp);
      return;
    }
    let cancelled = false;
    const ctrl = new AbortController();
    const load = async () => {
      const g = await fetchMapStyle(ctrl.signal);
      if (cancelled || ctrl.signal.aborted) return;
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setGrant(g);
      if (!g) {
        setBasemapError("Basemap unavailable — showing route status");
        return;
      }
      const exp = Date.parse(g.expires_at);
      const ms = Number.isFinite(exp) ? exp - Date.now() - 60_000 : 60_000;
      const delay = Math.max(5_000, Math.min(ms, 5 * 60_000));
      grantTimerRef.current = setTimeout(() => {
        if (cancelled) return;
        const retry = new AbortController();
        void fetchMapStyle(retry.signal).then((ng) => {
          if (cancelled || retry.signal.aborted) return;
          if (ng) setGrant(ng);
        });
      }, delay);
    };
    void load();
    return () => {
      cancelled = true;
      ctrl.abort();
      if (grantTimerRef.current) clearTimeout(grantTimerRef.current);
    };
  }, [styleGrantProp]);

  const ensureIframe = useCallback(() => {
    const node = containerRef.current as unknown as HTMLElement | null;
    if (!node || typeof document === "undefined") return null;
    let iframe = node.querySelector("iframe") as HTMLIFrameElement | null;
    if (!iframe) {
      iframe = document.createElement("iframe");
      iframe.title = "Live route to hospital";
      iframe.setAttribute("sandbox", "allow-scripts allow-same-origin");
      iframe.style.width = "100%";
      iframe.style.height = "100%";
      iframe.style.border = "0";
      iframe.style.display = "block";
      // Card preview (short) must not swallow the Pressable that opens the sheet.
      // Sheet view (tall) stays pannable.
      (iframe.style as unknown as Record<string, string>).pointerEvents =
        height > 0 && height < 160 ? "none" : "auto";
      // srcDoc carries the bundled document
      (iframe as unknown as { srcdoc: string }).srcdoc = MAP_DOCUMENT_HTML;
      node.appendChild(iframe);
    }
    iframeRef.current = iframe;
    return iframe;
  }, []);

  useEffect(() => {
    const iframe = ensureIframe();
    if (!iframe) return;
    const onMsg = (ev: MessageEvent) => {
      try {
        const data =
          typeof ev.data === "string" ? JSON.parse(ev.data) : ev.data;
        if (!data || typeof data !== "object") return;
        if ((data as { type?: string }).type === "ready") setReady(true);
        else if ((data as { type?: string }).type === "style-loaded") {
          // Recovery clears the error and rearms the retry budget.
          basemapRetriesRef.current = 0;
          setBasemapError(null);
        } else if ((data as { type?: string }).type === "error") {
          // Never surface renderer/MapLibre raw error text (URLs, status
          // codes) — retry the basemap init a couple of times (transient
          // tile failures are common), then fall back in plain language.
          if (basemapRetriesRef.current < 2) {
            basemapRetriesRef.current += 1;
            setBasemapError(null);
            setInitSent(false);
          } else {
            setBasemapError(
              "Map couldn't load right now — showing route status",
            );
          }
        }
      } catch {}
    };
    window.addEventListener("message", onMsg);
    return () => {
      window.removeEventListener("message", onMsg);
    };
  }, [ensureIframe]);

  const post = useCallback((payload: Record<string, unknown>) => {
    const iframe = iframeRef.current;
    if (!iframe?.contentWindow) return;
    try {
      // The framed document exposes window.__seedgrantReceive; deliver via
      // postMessage and the framed helper proxies it.
      iframe.contentWindow.postMessage(payload, "*");
    } catch {}
  }, []);

  const sendInit = useCallback(() => {
    if (!grant || !apiBase) return;
    const style = resolveStyleAssets(grant.style, apiBase);
    const destKey = usable(destination)
      ? `${(destination as LatLon).latitude}:${(destination as LatLon).longitude}`
      : "";
    const isDestChange =
      prevDestKeyRef.current !== null && prevDestKeyRef.current !== destKey;
    const shouldFit = !didFitRef.current || isDestChange;
    post({
      type: "init",
      style,
      asset_token: grant.asset_token,
      apiBase,
      origin: copyLL(origin),
      destination: copyLL(destination),
      route: Array.isArray(routeProp)
        ? routeProp.filter((p): p is LatLon => usable(p))
        : [],
      fit: shouldFit,
    });
    if (shouldFit && destKey) prevDestKeyRef.current = destKey;
    if (Array.isArray(routeProp) && routeProp.length >= 2)
      didFitRef.current = true;
    setInitSent(true);
  }, [grant, apiBase, origin, destination, routeProp, post]);

  const sendUpdate = useCallback(() => {
    if (!ready || !initSent) return;
    const destKey = usable(destination)
      ? `${(destination as LatLon).latitude}:${(destination as LatLon).longitude}`
      : "";
    // Fit only on a genuine destination change (or first destination
    // arrival) — never on empty→empty GPS-only updates.
    const shouldFit =
      (prevDestKeyRef.current === null && destKey !== "") ||
      (prevDestKeyRef.current !== null && prevDestKeyRef.current !== destKey);
    post({
      type: "update",
      apiBase,
      asset_token: grant?.asset_token,
      origin: copyLL(origin),
      destination: copyLL(destination),
      route: Array.isArray(routeProp)
        ? routeProp.filter((p): p is LatLon => usable(p))
        : [],
      fit: shouldFit,
    });
    if (shouldFit) {
      prevDestKeyRef.current = destKey;
      didFitRef.current = true;
    }
  }, [ready, initSent, apiBase, grant, origin, destination, routeProp, post]);

  useEffect(() => {
    if (ready && grant && !initSent) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      sendInit();
    }
  }, [ready, grant, initSent, sendInit]);

  useEffect(() => {
    if (ready && initSent) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      sendUpdate();
    }
  }, [ready, initSent, origin, destination, routeProp, grant]);

  useEffect(() => {
    return () => {
      if (grantTimerRef.current) clearTimeout(grantTimerRef.current);
      try {
        post({ type: "dispose" });
      } catch {}
      iframeRef.current = null;
    };
  }, [post]);

  const fallback = useMemo(
    () => <RouteMap active={active} large={height > 160} />,
    [active, height],
  );

  if (basemapError) {
    return (
      <View
        style={[s.wrap, { height }]}
        accessibilityLabel="Live route to hospital"
      >
        {fallback}
        <View style={s.statusBar}>
          <Txt style={s.statusText}>
            {basemapError} · Route data in memory
            {usable(origin)
              ? ` · ${(origin as LatLon).latitude.toFixed(4)}, ${(origin as LatLon).longitude.toFixed(4)}`
              : ""}
            {usable(destination)
              ? ` → ${(destination as LatLon).latitude.toFixed(4)}, ${(destination as LatLon).longitude.toFixed(4)}`
              : ""}
          </Txt>
        </View>
      </View>
    );
  }

  return (
    <View
      ref={containerRef}
      style={[s.wrap, { height }]}
      accessibilityLabel="Live route to hospital"
    >
      {/* The iframe is appended imperatively in ensureIframe */}
    </View>
  );
}

const s = StyleSheet.create({
  wrap: { width: "100%", overflow: "hidden", position: "relative" },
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
